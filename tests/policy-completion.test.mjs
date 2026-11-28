import {answerPolicy,isExactPolicyRecall} from "../src/policy/answer.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {KnowledgeHandoffs} from "../src/policy/handoff.ts";
import {policyDecision,checkInsufficientKnowledge,streamPolicySources,verifyPolicySource} from "../src/policy/response.ts";
import {activeChunks,newMeter} from "../src/policy/store.ts";
import {renderSelection} from "../src/policy/chunks.ts";
import {workflowFixture} from "./helpers/workflow.mjs";
const id=()=>crypto.randomUUID(),signal=()=>new AbortController().signal;
const unsupported={answer:"No supported selection",kind:"unresolved",selected:[],candidates:[],retrievalQuery:"quantum lunar warranty"};
const checks={strategy:"verified source check",candidateCount:2,verifiedCount:2,rejectedCount:0};
function room(){const db=new DatabaseSync(":memory:");const sql={exec(query,...args){const s=db.prepare(query),rows=s.columns().length?s.all(...args):(s.run(...args),[]);return{toArray:()=>rows};}};const tx=fn=>{db.exec("BEGIN");try{const result=fn();db.exec("COMMIT");return result;}catch(error){db.exec("ROLLBACK");throw error;}};return{db,sql,tx,store:new KnowledgeHandoffs(sql,tx,()=>100),close:()=>db.close()};}
async function sources(e){const all=await activeChunks(e.binding,new Date().toISOString().slice(0,10),newMeter());return[all.find(c=>c.heading==="Annual trial refunds"),all.find(c=>c.heading==="Data export")];}
test("one focused clarification leads to escalation or a grounded answer, without an endless question loop",()=>{
  const first=policyDecision(unsupported,{},"Does a quantum lunar warranty apply?");assert.equal(first.kind,"clarification");assert.match(first.answer,/Which product or policy/);assert.equal(first.nextContext.policyReview.question,"Does a quantum lunar warranty apply?");
  const second=policyDecision(unsupported,first.nextContext,"The lunar cargo plan.");assert.equal(second.kind,"escalation");assert.equal(second.episode.question,"Does a quantum lunar warranty apply?");assert.match(second.answer,/No ticket has been queued/);assert.equal(second.nextContext.policyReview,undefined);
  const ambiguity=policyDecision({...unsupported,kind:"clarification",answer:"Do you mean the trial or export?",options:[]},{},"Which deadline?");assert.equal(ambiguity.answer,"Do you mean the trial or export?");
  const resolved=policyDecision({...unsupported,kind:"answer",selected:[{heading:"Annual trial refunds"}]},ambiguity.nextContext,"The annual trial.");assert.equal(resolved.nextContext.policyReview,undefined);assert.equal(resolved.nextContext.pendingQuestion,undefined);
});
test("insufficient knowledge performs a separate real keyword/source check without another model call",async()=>{
  const e=await workflowFixture();try{
    const selected=await sources(e),result={...unsupported,candidates:[selected[0]],retrievalQuery:"annual trial refund"};
    const answer=await checkInsufficientKnowledge({POLICY_DB:e.binding,AI:{run(){throw Error("Unexpected inference");}}},result,signal());assert.ok(answer.verifiedCount>=1);assert.equal(answer.rejectedCount,0);assert.match(answer.strategy,/independent keyword/);
    const empty=await checkInsufficientKnowledge({POLICY_DB:e.binding},unsupported,signal());assert.equal(empty.candidateCount,0);
  }finally{e.close();}
});
test("first meaningful verified source is delivered while the next authoritative read is still blocked",async()=>{
  const e=await workflowFixture();try{
    const selected=await sources(e);let release,entered=false;const gate=new Promise(resolve=>release=resolve);
    const stream=streamPolicySources(e.binding,selected,signal(),{verify:async(db,chunk,s,d)=>{if(chunk.id===selected[1].id){entered=true;await gate;}return verifyPolicySource(db,chunk,s,d);}});
    const first=await stream.next();assert.match(first.value,/14 calendar days/);assert.match(first.value,/policy-sources\/subscription\/2.0/);assert.doesNotMatch(first.value,/export remains available/);
    let settled=false;const next=stream.next().then(value=>(settled=true,value));await new Promise(resolve=>setImmediate(resolve));assert.equal(entered,true);assert.equal(settled,false);
    release();const second=await next;assert.match(second.value,/60 days/);assert.equal((await stream.next()).done,true);assert.equal(first.value+second.value,renderSelection('{"sources":[0,1]}',selected).answer);
  }finally{e.close();}
});
test("single-source delivery is one verified record; cancellation never emits later or model-authored content",async()=>{
  const e=await workflowFixture();try{
    const selected=await sources(e),parts=[];for await(const text of streamPolicySources(e.binding,[selected[0]],signal()))parts.push(text);assert.equal(parts.length,1);assert.match(parts[0],/14 calendar days/);
    const controller=new AbortController(),iterator=streamPolicySources(e.binding,selected,controller.signal);await iterator.next();controller.abort();await assert.rejects(()=>iterator.next(),error=>error.name==="AbortError");
    const before=new AbortController();before.abort();await assert.rejects(()=>streamPolicySources(e.binding,selected,before.signal).next());
  }finally{e.close();}
});
test("a policy retired or modified after the first source cannot be emitted as the next verified source",async()=>{
  for(const mutation of ["effective_to='2026-11-01'","source_hash='tampered'","body=body||'unexpected content'"]){const e=await workflowFixture();try{
    const selected=await sources(e),stream=streamPolicySources(e.binding,selected,signal());assert.match((await stream.next()).value,/14 calendar days/);e.db.exec("UPDATE loopp_policy_documents SET "+mutation+" WHERE document_id='subscription' AND version='2.0'");await assert.rejects(()=>stream.next(),error=>error.name==="PolicyEvidenceChanged");
  }finally{e.close();}}
});
test("knowledge ticket requires explicit confirmation, replays once and rejects request-ID reuse",()=>{
  const r=room();try{
    const proposal=id(),request=id();r.store.offer(proposal,"Original synthetic question","Clarification","no_support",checks);assert.equal(r.store.list()[0].status,"pending");assert.equal(r.store.confirm(proposal,request,false).status,"explicit_confirmation_required");
    const done=r.store.confirm(proposal,request,true);assert.equal(done.status,"queued");assert.ok(done.review.ticketId);assert.equal(r.store.confirm(proposal,id(),true).review.ticketId,done.review.ticketId);assert.equal(r.store.confirm(proposal,request,true).review.ticketId,done.review.ticketId);
    const other=id();r.store.offer(other,"Other question","Detail","no_support",checks);assert.equal(r.store.confirm(other,request,true).status,"request_id_conflict");assert.equal(r.store.list().filter(x=>x.status==="queued").length,1);
    const restored=new KnowledgeHandoffs(r.sql,r.tx,()=>100);assert.equal(restored.list().find(x=>x.id===proposal).ticketId,done.review.ticketId);
  }finally{r.close();}
});
test("knowledge ticket write is atomic, expired proposals fail and another room has no access",()=>{
  const a=room(),b=room();try{
    const proposal=id();a.store.offer(proposal,"Synthetic question","Detail","no_support",checks);assert.equal(b.store.confirm(proposal,id(),true).status,"review_not_found");assert.deepEqual(b.store.list(),[]);
    a.db.exec("CREATE TRIGGER fail_request BEFORE INSERT ON loopp_knowledge_requests BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");assert.throws(()=>a.store.confirm(proposal,id(),true));assert.equal(a.store.list()[0].status,"pending");assert.equal(a.store.list()[0].ticketId,null);
    const late=new KnowledgeHandoffs(a.sql,a.tx,()=>700000);assert.equal(late.confirm(proposal,id(),true).status,"review_expired");
  }finally{a.close();b.close();}
});

test("real provider prompt retains the entire unresolved question when the latest turn only clarifies a topic",async()=>{
  const e=await workflowFixture();try{
    const original="Is exported account data insured against lunar radiation?";let sent;
    const binding={run:async(_model,input)=>{sent=input;return{choices:[{message:{role:"assistant",content:'{"sources":[]}'},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:5}};}};
    const result=await answerPolicy({POLICY_DB:e.binding,AI:binding},"I mean exporting my account data.","keyword",signal(),{state:{pendingQuestion:original,policyReview:{id:id(),question:original,reason:"ambiguity"}},messages:[]});
    const payload=JSON.parse(sent.messages.find(m=>m.role==="user").content);assert.equal(payload.originalQuestion,original);assert.match(sent.messages.find(m=>m.role==="system").content,/ENTIRE original question/);assert.equal(result.kind,"unresolved");
  }finally{e.close();}
});

test("unsupported and legacy questions cannot become an unrelated cited answer after a topic clarification",async()=>{
  for(const reason of ["insufficient_support",undefined]){const e=await workflowFixture();try{
    const original="Does the policy guarantee insurance for account exports against lunar radiation?";
    const first=policyDecision(unsupported,{},original),state={...first.nextContext,policyReview:{...first.nextContext.policyReview,reason}};
    let calls=0;
    const result=await answerPolicy({POLICY_DB:e.binding,AI:{run(){calls++;throw Error("No inference allowed");}},POLICY_INDEX:{query(){throw Error("No remote vector query allowed");}}},"I mean exporting my account data.","vector",signal(),{state,messages:[]});
    assert.equal(calls,0);assert.equal(result.meter.embeddingRequests,0);assert.equal(result.kind,"unresolved");assert.ok(result.candidates.length>0);assert.match(result.retrievalQuery,/lunar radiation/);
    const exportSource=(await sources(e))[1];
    const accidentalSelection={...result,kind:"answer",selected:[exportSource],answer:"Export remains available for 60 days."};
    const decision=policyDecision(accidentalSelection,state,"I mean exporting my account data.");
    assert.equal(decision.kind,"escalation");assert.equal(decision.episode.question,original);assert.doesNotMatch(decision.answer,/60 days/);
    const verified=await checkInsufficientKnowledge({POLICY_DB:e.binding},result,signal());assert.ok(verified.verifiedCount>0);
  }finally{e.close();}}
});

test("source-backed ambiguity can resolve without sending every clarification to human review",async()=>{
  const e=await workflowFixture();try{
    const original="Which deadline applies: annual trial refund or export after cancellation?";
    const first=policyDecision({...unsupported,kind:"clarification",answer:"Do you mean annual trial refunds or data export?",options:[]},{},original);
    assert.equal(first.nextContext.policyReview.reason,"ambiguity");let payload;
    const binding={run:async(_model,input)=>{payload=JSON.parse(input.messages.find(m=>m.role==="user").content);return{choices:[{message:{role:"assistant",content:JSON.stringify({sources:[payload.candidates.findIndex(c=>c.heading==="Annual trial refunds")]})},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:5}};}};
    const selected=await answerPolicy({POLICY_DB:e.binding,AI:binding},"The annual trial subscription.","keyword",signal(),{state:first.nextContext,messages:[]});
    assert.equal(payload.originalQuestion,original);assert.equal(selected.kind,"answer");assert.match(selected.answer,/14 calendar days/);
    const decision=policyDecision(selected,first.nextContext,"The annual trial subscription.");assert.equal(decision.kind,"answer");assert.equal(decision.nextContext.policyReview,undefined);
  }finally{e.close();}
});


test("explicit deadline recall re-verifies one current source without AI; new conditions still use selection",async()=>{
 const e=await workflowFixture();try{
  const selected=(await sources(e))[0];const state=policyDecision({...unsupported,kind:'answer',selected:[selected],retrievalQuery:'annual trial',answer:'verified'}, {},'The annual trial subscription.').nextContext;
  let calls=0;const env={POLICY_DB:e.binding,AI:{async run(){calls++;return{choices:[{message:{role:'assistant',content:'{"sources":[]}'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1}};}}};
  const result=await answerPolicy(env,'How many days was that deadline again?','keyword',signal(),{state,messages:[]});assert.match(result.answer,/14 calendar days/);assert.equal(result.usage,null);assert.equal(calls,0);
  await answerPolicy(env,'How many days was that deadline again for a suspended account?','keyword',signal(),{state,messages:[]});assert.equal(calls,1);
  e.db.prepare("UPDATE loopp_policy_documents SET effective_to='2026-11-25' WHERE document_id=? AND version=?").run(selected.documentId,selected.version);
  await assert.rejects(()=>answerPolicy(env,'How many days was that deadline again?','keyword',signal(),{state,messages:[]}),error=>error.name==='PolicyEvidenceChanged');assert.equal(calls,1);
 }finally{e.close();}
});


test("one verified topic can ask a focused clarification without inventing a second alternative",async()=>{
 const e=await workflowFixture();try{
  const env={POLICY_DB:e.binding,AI:{async run(_model,input){const data=JSON.parse(input.messages.find(m=>m.role==='user').content);const index=data.candidates.findIndex(c=>c.heading==='Annual trial refunds');assert.ok(index>=0);return{choices:[{message:{role:'assistant',content:JSON.stringify({sources:[],clarify:[index]})},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:6}};}}};
  const selected=await answerPolicy(env,'Which refund deadline applies to my subscription?','keyword',signal());assert.equal(selected.kind,'clarification');assert.equal(selected.options.length,1);assert.match(selected.answer,/Does your question concern Annual trial refunds/);assert.doesNotMatch(selected.answer,/14 calendar days/);
  const next=policyDecision(selected,{},'Which refund deadline applies to my subscription?');assert.equal(next.nextContext.policyReview.reason,'ambiguity');
 }finally{e.close();}
});

test("spoken repeat disfluencies reuse only a verified current source and never bypass unresolved questions",async()=>{
 const e=await workflowFixture();try{
  const selected=(await sources(e))[0];
  const state=policyDecision({...unsupported,kind:'answer',selected:[selected],retrievalQuery:'annual trial',answer:'verified'}, {},'The annual trial subscription.').nextContext;
  let calls=0;const env={POLICY_DB:e.binding,AI:{async run(){calls++;return{choices:[{message:{role:'assistant',content:'{"sources":[]}'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1}};}}};
  for(const query of ['How how many days was the deadline again?','Please please repeat that deadline.','What what was the deadline again?']){
   assert.equal(isExactPolicyRecall(query),true);
   const result=await answerPolicy(env,query,'keyword',signal(),{state,messages:[]});
   assert.match(result.answer,/14 calendar days/);assert.equal(result.selectionMethod,'current-source-recall');
  }
  assert.equal(calls,0);
  for(const query of ['How how many days was the deadline again for a suspended account?','Please please repeat that deadline and approve my refund.','Do not repeat that deadline.'])assert.equal(isExactPolicyRecall(query),false);
  await answerPolicy(env,'Please please repeat that deadline.','keyword',signal(),{state:{...state,pendingQuestion:'What about my suspended account?'},messages:[]});assert.equal(calls,1);
  const unresolved=await answerPolicy(env,'Please please repeat that deadline.','keyword',signal(),{state:{...state,policyReview:{id:'unresolved',question:'Is my lunar cargo covered?',reason:'insufficient_support'}},messages:[]});
  assert.equal(unresolved.kind,'unresolved');assert.equal(calls,1);
  await answerPolicy(env,'Please please repeat that deadline.','keyword',signal(),{state:{...state,lastSources:[selected,selected]},messages:[]});assert.equal(calls,2);
 }finally{e.close();}
});

test("same original text with different added conditions retains independent pending handoffs across restart",()=>{
 const e=room();try{
  const a=id(),b=id();e.store.offer(a,'What is the deadline?','For account export, including lunar insurance.','unsupported',checks);
  e.store.offer(b,'What is the deadline?','For the annual trial, with an unconditional guarantee.','unsupported',checks);
  const restored=new KnowledgeHandoffs(e.sql,e.tx,()=>100);const list=restored.list();assert.equal(list.length,2);assert.ok(list.every(r=>r.status==='pending'&&r.ticketId===null));
  assert.equal(list.find(r=>r.id===a).followup,'For account export, including lunar insurance.');assert.equal(list.find(r=>r.id===b).followup,'For the annual trial, with an unconditional guarantee.');
  const ticket=restored.confirm(b,id(),true).review.ticketId;assert.ok(ticket);assert.equal(restored.list().find(r=>r.id===a).status,'pending');assert.equal(restored.list().find(r=>r.id===a).ticketId,null);
 }finally{e.close();}
});

test("natural definite and polite repeats plus observed singular-day STT remain tightly anchored",async()=>{
 for(const text of ['Please repeat the deadline.','Can you repeat?','Could you please repeat that answer?','How how many day was the deadline again?'])assert.equal(isExactPolicyRecall(text),true,text);
 for(const text of ['Please repeat the deadline for the monthly plan.','Can you repeat and guarantee insurance?','How many days was the deadline again for business accounts?','Please repeat my new deadline.','How many business days was the deadline again?','How many calendar days was the deadline again?'])assert.equal(isExactPolicyRecall(text),false,text);
 const e=await workflowFixture();try{const prior=(await sources(e))[0];let calls=0;const AI={run(){calls++;throw Error('Unexpected inference');}};
  for(const question of ['Please repeat the deadline.','Can you repeat?','How how many day was the deadline again?']){const result=await answerPolicy({POLICY_DB:e.binding,AI},question,'keyword',signal(),{state:{lastSources:[prior]},messages:[]});assert.equal(result.selectionMethod,'current-source-recall');assert.match(result.answer,/14 calendar days of purchase/);}
  assert.equal(calls,0);
 }finally{e.close();}
});
