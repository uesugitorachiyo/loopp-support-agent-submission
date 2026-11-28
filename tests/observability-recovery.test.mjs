import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {ObservationStore,SynthesisAttribution,observeBinding,redactTrace,turnCost,failureCode,recoveryText,publicObservations} from "../src/observability.ts";
import {boundedRead} from "../src/recovery.ts";
import {TurnLedger,sessionConnection} from "../src/conversation.ts";

function database(){const db=new DatabaseSync(":memory:");return{db,sql:{exec(query,...args){const stmt=db.prepare(query);const rows=stmt.columns().length?stmt.all(...args):(stmt.run(...args),[]);return{toArray:()=>rows,[Symbol.iterator]:()=>rows[Symbol.iterator]()};}}};}
test("ordinary diagnostics omit prompt payloads at the server boundary while retaining actual usage",()=>{
 const raw={turns:[{requestId:'r',source:'chat',status:'completed',calls:[{id:'call',model:'fixture',prompt:{privateInstruction:'private-customer-content',api_key:'never-include'},inputTokens:17,outputTokens:3}],tools:[],tts:[]}],speechCalls:[],sdkMetrics:[],prices:{}};
 const safe=publicObservations(raw);assert.doesNotMatch(JSON.stringify(safe),/private-customer-content|never-include/);assert.equal(safe.turns[0].calls[0].inputTokens,17);assert.equal(raw.turns[0].calls[0].prompt.api_key,'never-include');
 const operator=publicObservations(raw,true);assert.match(JSON.stringify(operator),/private-customer-content/);assert.doesNotMatch(JSON.stringify(operator),/never-include/);
});
test("binding observer preserves real inputs/options, redacts diagnostic copies and retains unknown failed usage",async()=>{
  const {db,sql}=database();try{
    let now=10;const store=new ObservationStore(sql,()=>now);store.begin("request","chat");
    const fixtureEmail=["customer","example.test"].join("@");
    const input={messages:[{content:`Contact ${fixtureEmail}, Bearer synthetic-private-value`}],api_key:"synthetic-secret-value"},options={signal:new AbortController().signal};
    let invocations=0;const binding={async run(model,body,opts){assert.equal(body,input);assert.equal(opts,options);invocations++;now+=5;if(invocations===2){const error=new Error("do not expose provider secrets");error.statusCode=429;throw error;}return{usage:{prompt_tokens:100,completion_tokens:20}};}};
    const observed=observeBinding(binding,store,"request",()=>{});await observed.run("@cf/qwen/qwen3.8-27b",input,options);await assert.rejects(()=>observed.run("@cf/qwen/qwen3.8-27b",input,options));
    const row=store.get("request"),cost=turnCost(row);assert.equal(row.calls.length,2);assert.equal(row.calls[1].failure,"rate_limited");assert.equal(cost.unreportedLlmCalls,1);assert.equal(cost.inputTokens,100);assert.ok(Math.abs(cost.llmUsd-0.000109)<1e-12);
    const trace=JSON.stringify(row);assert.doesNotMatch(trace,/customer@example|synthetic-private-value|synthetic-secret-value|provider secrets/);assert.equal(invocations,2);
  }finally{db.close();}
});
test("known subtotal is partial, simulated usage is never priced, and interrupted STT is not invented",()=>{
  const {db,sql}=database();try{
    let now=100;const store=new ObservationStore(sql,()=>now);store.begin("voice","voice");store.tts("voice","Hello",10,false);assert.equal(turnCost(store.get("voice")).ttsUsd,0.000075);
    store.begin("fixture","chat",true);const call=store.modelStart("fixture","@cf/qwen/qwen3.8-27b",{});store.modelEnd("fixture",call,{usage:{prompt_tokens:100,completion_tokens:20}});assert.equal(turnCost(store.get("fixture")).knownSubtotalUsd,null);
    const closed=store.callStart();now=2100;store.callEnd(closed);store.callStart();store.recover();const restored=new ObservationStore(sql,()=>now).snapshot();assert.equal(restored.speechCalls[0].approximateDurationMs,2000);assert.equal(restored.speechCalls[1].status,"interrupted");assert.equal(restored.speechCalls[1].approximateDurationMs,undefined);
  }finally{db.close();}
});
test("turn data, safe SDK summaries and browser timings persist with first-observation semantics",()=>{
  const {db,sql}=database();try{
    let now=10;const store=new ObservationStore(sql,()=>now);store.begin("a","chat");now=30;store.finish("a","completed");store.browserTiming("a",40);store.browserTiming("a",999);store.sdk({turnId:"sdk_1",source:"text",outcome:"completed",turnTotalMs:20});
    const restored=new ObservationStore(sql).snapshot();assert.equal(restored.turns[0].browserVisibleMs,40);assert.equal(restored.sdkMetrics[0].turnTotalMs,20);assert.equal(restored.turns[0].endedAt,30);
  }finally{db.close();}
});
test("ten-per-minute admission does not block reconciliation/approval and recovers after the window",()=>{
  const {db,sql}=database();try{
    let now=100000;const ledger=new TurnLedger(sql,()=>now,null);const ids=[];
    for(let i=0;i<10;i++){const id=crypto.randomUUID();const source=i%2?"voice":"chat";ids.push(id);assert.equal(ledger.reserve(id,source,"read "+i).kind,"accepted");ledger.finish(id,"completed");}
    assert.equal(ledger.reserve(ids[0],"chat","read 0").kind,"duplicate");const rejected=ledger.reserve(crypto.randomUUID(),"chat","eleventh");assert.equal(rejected.kind,"rate_limited");assert.equal(rejected.retryAfterMs,60000);
    const approval=crypto.randomUUID();assert.equal(ledger.reserve(approval,"chat","approval",{read:false}).kind,"accepted");ledger.finish(approval,"completed");now+=60001;assert.equal(ledger.reserve(crypto.randomUUID(),"chat","normal after window").kind,"accepted");
  }finally{db.close();}
});
test("read timeout/cancellation settles once and does not trigger a provider retry",async()=>{
  let calls=0,signal;await assert.rejects(()=>boundedRead(async current=>{calls++;signal=current;await new Promise(resolve=>setTimeout(resolve,20));return"late answer";},new AbortController().signal,2),error=>error.name==="TimeoutError");assert.equal(calls,1);assert.equal(signal.aborted,true);
  const cancelled=new AbortController();cancelled.abort();let cancelledCalls=0;await assert.rejects(()=>boundedRead(async()=>{cancelledCalls++;return"must not be shown";},cancelled.signal),error=>error.name==="AbortError");assert.equal(cancelledCalls,0);
  assert.equal(failureCode(new DOMException("private provider error","TimeoutError")),"timeout");assert.equal(failureCode({cause:{statusCode:429}}),"rate_limited");assert.doesNotMatch(recoveryText("outcome_unknown"),/No action was executed|No money moved/);assert.match(recoveryText("outcome_unknown"),/saved receipt/);
});
test("observation failure cannot break delivery or bypass expired-session suppression",()=>{
  let now=1;const sent=[];const connection={state:{expiresAt:10,sessionKeyId:"current"},send:message=>sent.push(message),close(){}};const secured=sessionConnection(connection,()=>now,"current",()=>{throw Error("observer unavailable");});secured.send("before expiry");now=11;secured.send("after expiry");assert.deepEqual(sent,["before expiry"]);
});
test("trace redaction truncates bounded copies without modifying inputs",()=>{
  const input={token:"synthetic-canary",messages:[{content:"x".repeat(19000)}]};const output=redactTrace(input);assert.equal(output.truncated,true);assert.doesNotMatch(JSON.stringify(output),/synthetic-canary/);assert.equal(input.token,"synthetic-canary");
});
test("TTS child signals cannot attach old cancelled text to a newer identical reply",()=>{
  const tickets=new SynthesisAttribution(),old=new AbortController(),current=new AbortController();tickets.enqueue("old",old.signal,"same sentence");old.abort();tickets.enqueue("current",current.signal,"same sentence");assert.equal(tickets.take("same sentence"),"current");assert.equal(tickets.take("same sentence"),undefined);
});

test("room summary includes older turns, separates timing samples and omits prompts",()=>{
  const {db,sql}=database();
  try {
    const store=new ObservationStore(sql);
    for(let n=0;n<14;n++)store.begin("turn-"+n,n===0?"voice":"chat");
    store.voiceTiming("turn-0",1250);
    store.finish("turn-2","completed");
    store.browserTiming("turn-2",250);
    const model="@cf/qwen/qwen3.8-27b";
    const call=store.modelStart("turn-0",model,{secretInstruction:"private words"});
    store.modelEnd("turn-0",call,{usage:{prompt_tokens:3,completion_tokens:7}});
    store.modelStart("turn-13",model,{});
    const summary=store.conversationSummary();
    assert.equal(summary.total,14);
    assert.deepEqual(summary.latency,{voice:{totalMs:1250,count:1},chat:{totalMs:250,count:1}});
    assert.deepEqual([summary.inputTokens,summary.outputTokens,summary.missingCalls],[3,7,1]);
    assert.equal(summary.pricedTurns,1);
    assert.ok(summary.subtotalUsd>0);
    assert.deepEqual(summary.services,[model]);
    assert.doesNotMatch(JSON.stringify(summary),/private words|secretInstruction/);
  } finally {db.close();}
});
