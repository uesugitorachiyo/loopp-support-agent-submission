import test from "node:test";
import assert from "node:assert/strict";
import {MockLanguageModelV3} from "ai/test";
import {runWorkflowReview} from "../src/workflow/agent.ts";
import {createWorkflowTools} from "../src/workflow/tools.ts";
import {actor,workflowFixture} from "./helpers/workflow.mjs";

const input="Review my duplicate charge for LP-1042 order ORD-2042.";
function response(name,args){return{content:[{type:"tool-call",toolCallId:crypto.randomUUID(),toolName:name,input:JSON.stringify(args)}],finishReason:{unified:"tool-calls",raw:"tool_calls"},usage:{inputTokens:{total:10,noCache:10,cacheRead:0,cacheWrite:0},outputTokens:{total:5,text:5,reasoning:0}},warnings:[]};}
function modelFixture({forceRefund=false,unknown=false,beforeStep=()=>{}}={}){
  let step=0;const seen=[];
  const model=new MockLanguageModelV3({doGenerate:async options=>{
    beforeStep(step);const name=options.tools[0].name;seen.push({name,prompt:options.prompt});
    assert.equal(options.tools.length,1,"only the next authorized capability is exposed");
    const args=name==="verify_customer_account"?{case_id:unknown?"LP-9999":"LP-1042",order_reference:"ORD-2042",human_review:!forceRefund&&JSON.stringify(options.prompt).includes("speak to a human")}:name==="retrieve_refund_policy"?{}:{human_review:!forceRefund&&JSON.stringify(options.prompt).includes("suspended")};
    step++;return response(name,args);
  }});return{model,seen};
}
test("three actual SDK tools receive preceding results; UI confirmation alone commits one effect",async()=>{
  const env=await workflowFixture();try{
    const fixture=modelFixture(),events=[];
    const result=await runWorkflowReview(fixture.model,env.service,input,new AbortController().signal,{requestId:crypto.randomUUID(),emit:event=>events.push(event)});
    assert.deepEqual(fixture.seen.map(call=>call.name),["verify_customer_account"]);
    assert.equal(result.modelSteps,1);assert.equal(result.review.proposal.kind,"refund");assert.equal(env.count("loopp_demo_refunds"),0);
    assert.deepEqual(events.filter(event=>event.phase==="completed").map(event=>event.name),["verify_customer_account","retrieve_refund_policy","prepare_resolution"]);assert.equal(events[2].invokedBy,"orchestrator");
    assert.equal(events.length,6);for(let i=0;i<6;i+=2){assert.equal(events[i].phase,"start");assert.equal(events[i+1].phase,"completed");assert.equal(events[i].invocationId,events[i+1].invocationId);}
    const requestId=crypto.randomUUID(),execute=createWorkflowTools(env.service,{requestId,capability:"confirmation"});
    const args={proposalId:result.review.proposal.id,requestId,confirmed:true};const done=await execute.execute_simulated_action.execute(args);
    const retry=await createWorkflowTools(env.service,{requestId,capability:"confirmation"}).execute_simulated_action.execute(args);
    assert.equal(done.receipt.receipt_id,retry.receipt.receipt_id);assert.equal(env.count("loopp_demo_refunds"),1);
  }finally{env.close();}
});
test("model fixture adapts its next action to suspended contract; a false refund selection is also guarded",async()=>{
  for(const forceRefund of [false,true]){const env=await workflowFixture();try{
    env.db.prepare("UPDATE loopp_demo_accounts SET contract_status='suspended' WHERE actor=?").run(actor);
    const fixture=modelFixture({forceRefund}),result=await runWorkflowReview(fixture.model,env.service,input,new AbortController().signal);
    assert.equal(result.review.proposal.kind,"handoff");assert.equal(result.review.proposal.reason,"contract_or_tier_requires_human_review");assert.equal(env.count("loopp_demo_refunds"),0);
    const selected=result.events.find(event=>event.name==="prepare_resolution"&&event.phase==="start");assert.equal(selected.summary.humanReview,true);assert.equal(selected.invokedBy,"guardrail");assert.equal(result.modelSteps,1);
    const guarded=createWorkflowTools(env.service,{requestId:crypto.randomUUID(),capability:"review"});await guarded.verify_customer_account.execute({case_id:"LP-1042",order_reference:"ORD-2042"});await guarded.retrieve_refund_policy.execute({});assert.equal((await guarded.prepare_resolution.execute({human_review:false})).proposal.kind,"handoff");
    const done=await env.service.confirm(result.review.proposal.id,crypto.randomUUID(),true);assert.equal(done.receipt.kind,"handoff");assert.equal(env.count("loopp_demo_refunds"),0);
  }finally{env.close();}}
});
test("account lookup failure stops after one tool; missing references never invoke the provider",async()=>{
  const env=await workflowFixture();try{
    const fixture=modelFixture({unknown:true});const result=await runWorkflowReview(fixture.model,env.service,"Review LP-9999 ORD-2042",new AbortController().signal);
    assert.equal(result.modelSteps,1);assert.equal(result.review.proposal,undefined);assert.equal(result.review.status,"not_found_or_wrong_order");
    const missing=modelFixture();await runWorkflowReview(missing.model,env.service,"yes, refund now",new AbortController().signal);assert.equal(missing.seen.length,0);
  }finally{env.close();}
});
test("review capability cannot execute, and active-contract approval cannot survive later suspension",async()=>{
  const env=await workflowFixture();try{
    const proposal=(await env.service.review("LP-1042","ORD-2042")).proposal,requestId=crypto.randomUUID();
    const tools=createWorkflowTools(env.service,{requestId,capability:"review"});await assert.rejects(()=>tools.execute_simulated_action.execute({proposalId:proposal.id,requestId,confirmed:true}),/approval/);
    env.db.prepare("UPDATE loopp_demo_accounts SET contract_status='suspended' WHERE actor=?").run(actor);
    assert.equal((await env.service.confirm(proposal.id,requestId,true)).receipt,undefined);assert.equal(env.count("loopp_demo_refunds"),0);
  }finally{env.close();}
});
test("mid-chain read failure and cancellation produce no effect; telemetry failure cannot erase a receipt",async()=>{
  const env=await workflowFixture();try{
    const tools=createWorkflowTools(env.service,{requestId:crypto.randomUUID(),capability:"review"});await tools.verify_customer_account.execute({case_id:"LP-1042",order_reference:"ORD-2042"});
    const original=env.service.retrieveRefundPolicy.bind(env.service);env.service.retrieveRefundPolicy=async()=>{throw Error("synthetic D1 read unavailable");};
    await assert.rejects(()=>tools.retrieve_refund_policy.execute({}),/unavailable/);assert.equal(tools.events.at(-1).phase,"failed");assert.equal(env.count("loopp_demo_refunds"),0);env.service.retrieveRefundPolicy=original;
    const controller=new AbortController();controller.abort();const cancelled=createWorkflowTools(env.service,{requestId:crypto.randomUUID(),capability:"review",signal:controller.signal});await assert.rejects(()=>cancelled.verify_customer_account.execute({case_id:"LP-1042",order_reference:"ORD-2042"}));assert.equal(cancelled.events.at(-1).phase,"cancelled");
    const proposal=(await env.service.review("LP-1042","ORD-2042")).proposal,requestId=crypto.randomUUID();const observerFails=createWorkflowTools(env.service,{requestId,capability:"confirmation",emit:()=>{throw Error("synthetic observer disconnected");}});
    const done=await observerFails.execute_simulated_action.execute({proposalId:proposal.id,requestId,confirmed:true});assert.ok(done.receipt);assert.equal(observerFails.events.at(-1).phase,"completed");assert.equal(env.count("loopp_demo_refunds"),1);
  }finally{env.close();}
});


test("one AI intent can request human help even for an eligible account, with truthful orchestration attribution",async()=>{
 const env=await workflowFixture();try{
  const fixture=modelFixture(),result=await runWorkflowReview(fixture.model,env.service,"Please speak to a human about LP-1042 order ORD-2042.",new AbortController().signal);
  assert.equal(result.modelSteps,1);assert.equal(result.review.proposal.kind,"handoff");assert.equal(result.review.proposal.reason,"customer_requested_review");
  assert.deepEqual(result.events.filter(e=>e.phase==="completed").map(e=>e.invokedBy),["model","orchestrator","orchestrator"]);assert.equal(env.count("loopp_demo_refunds"),0);
 }finally{env.close();}
});
test("cancellation after the one model read cannot continue into a dependent proposal",async()=>{
 const env=await workflowFixture();try{
  const controller=new AbortController(),fixture=modelFixture(),events=[];
  await assert.rejects(()=>runWorkflowReview(fixture.model,env.service,input,controller.signal,{emit:event=>{events.push(event);if(event.name==='verify_customer_account'&&event.phase==='completed')controller.abort();}}));
  assert.equal(events.some(e=>e.name==='prepare_resolution'),false);assert.equal(env.count('loopp_demo_proposals'),0);assert.equal(env.count('loopp_demo_refunds'),0);
 }finally{env.close();}
});
