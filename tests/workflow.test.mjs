import {installWorkflowFixture} from "./helpers/workflow-setup.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { DemoWorkflow, workflowText } from "../src/workflow/store.ts";
import { ingestPolicies, newMeter } from "../src/policy/store.ts";
import corpus from "../src/policy/corpus.json" with {type:"json"};

const A="40000000-0000-4000-8000-000000000001", B="40000000-0000-4000-8000-000000000002";
const clock=Date.parse("2026-11-24T12:00:00Z");
async function setup() {
  const db=new DatabaseSync(":memory:");let loseAck=false,afterCommit;
  const binding={prepare(sql){let args=[];return{bind(...values){args=values;return this;},_execute(){const s=db.prepare(sql);return{results:s.columns().length?s.all(...args):(s.run(...args),[]),meta:{}};},async all(){return this._execute();},async run(){return this._execute();}};},async batch(statements){db.exec("BEGIN");let results;try{results=statements.map(s=>s._execute());db.exec("COMMIT");}catch(error){db.exec("ROLLBACK");throw error;}afterCommit?.();if(loseAck){loseAck=false;throw Error("synthetic acknowledgement lost after commit");}return results;}};
  await installWorkflowFixture(binding,A,()=>clock);
  const service=new DemoWorkflow(binding,A,()=>clock);await service.initialize();
  return{db,binding,service,close:()=>db.close(),loseNextAck:()=>{loseAck=true;},onCommit:callback=>{afterCommit=callback;}};
}
const count=(env,table)=>env.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const id=()=>crypto.randomUUID();

test("owned eligible order requires explicit confirmation; receipt readback and retries create one refund",async()=>{
  const e=await setup();try{
    const r=await e.service.review("LP-1042","ORD-2042");
    assert.deepEqual(r.trace.map(t=>t.step),["lookup_case","read_current_policy","check_eligibility","prepare_confirmation"]);
    assert.equal(r.proposal.kind,"refund");assert.equal(r.proposal.amount,4900);assert.equal(r.proposal.currency,"USD");
    assert.match(r.proposal.policy_url,/billing\/2.1#L\d+-L\d+/);assert.equal(count(e,"loopp_demo_refunds"),0);
    const request=id();assert.equal((await e.service.confirm(r.proposal.id,request,false)).status,"explicit_confirmation_required");
    assert.equal(count(e,"loopp_demo_refunds"),0);
    const receipt=await e.service.confirm(r.proposal.id,request,true);assert.equal(receipt.status,"committed");assert.ok(receipt.receipt.receipt_id);
    for(const retry of [request,id()]) assert.equal((await e.service.confirm(r.proposal.id,retry,true)).receipt.receipt_id,receipt.receipt.receipt_id);
    assert.equal(count(e,"loopp_demo_refunds"),1);assert.equal(count(e,"loopp_demo_action_audit"),5);
  }finally{e.close();}
});
test("wrong order, unknown case and another authenticated actor reveal no proposal or receipt",async()=>{
  const e=await setup();try{
    for(const [c,o] of [["LP-1042","ORD-9999"],["LP-9999","ORD-2042"]])assert.equal((await e.service.review(c,o)).status,"not_found_or_wrong_order");
    const proposal=(await e.service.review("LP-1042","ORD-2042")).proposal;
    const other=new DemoWorkflow(e.binding,B,()=>clock);
    assert.equal((await other.review("LP-1042","ORD-2042")).proposal,undefined);
    assert.equal((await other.confirm(proposal.id,id(),true)).status,"proposal_not_found");
    assert.deepEqual((await other.snapshot()).receipts,[]);assert.equal(count(e,"loopp_demo_refunds"),0);
  }finally{e.close();}
});
test("unverified, unproven duplicate and expired policy window only prepare a single confirmed human ticket",async()=>{
  const e=await setup();try{
    for(const n of [1043,1044,1045]){
      const r=await e.service.review(`LP-${n}`,`ORD-${n+1000}`);assert.equal(r.proposal.kind,"handoff");
      assert.equal((await e.service.confirm(r.proposal.id,id(),false)).receipt,undefined);
      const request=id(),done=await e.service.confirm(r.proposal.id,request,true);
      assert.equal(done.receipt.kind,"handoff");assert.equal((await e.service.confirm(r.proposal.id,request,true)).receipt.receipt_id,done.receipt.receipt_id);
    }
    assert.equal(count(e,"loopp_demo_refunds"),0);assert.equal(count(e,"loopp_demo_handoffs"),3);
  }finally{e.close();}
});
test("changed record fields and current policy fail closed inside the commit transaction",async()=>{
  for(const change of ["revision=2","order_ref='ORD-9999'","verified=0","duplicate_verified=0","amount=1","currency='EUR'","duplicate_charge='different'","charge_day='2026-01-01'","charge_day='2027-01-01'"]){
    const e=await setup();try{const p=(await e.service.review("LP-1042","ORD-2042")).proposal;e.db.exec(`UPDATE loopp_demo_cases SET ${change}`);assert.equal((await e.service.confirm(p.id,id(),true)).receipt,undefined,change);assert.equal(count(e,"loopp_demo_refunds"),0);}finally{e.close();}
  }
  const e=await setup();try{const p=(await e.service.review("LP-1042","ORD-2042")).proposal;e.db.exec("UPDATE loopp_policy_documents SET source_hash='changed' WHERE document_id='billing' AND version='2.1'");assert.equal((await e.service.confirm(p.id,id(),true)).status,"policy_changed_or_unavailable");assert.equal(count(e,"loopp_demo_refunds"),0);}finally{e.close();}
});
test("expired proposal and pre-dispatch cancellation never write an effect",async()=>{
  const e=await setup();try{
    const p=(await e.service.review("LP-1042","ORD-2042")).proposal;
    const late=new DemoWorkflow(e.binding,A,()=>clock+11*60000);assert.equal((await late.confirm(p.id,id(),true)).status,"proposal_expired");
    const controller=new AbortController();controller.abort();assert.equal((await e.service.confirm(p.id,id(),true,controller.signal)).status,"cancelled_before_commit");
    assert.equal(count(e,"loopp_demo_refunds"),0);
  }finally{e.close();}
});
test("parallel new request IDs for the same charge converge on one durable receipt",async()=>{
  const e=await setup();try{
    const p=(await e.service.review("LP-1042","ORD-2042")).proposal;
    const results=await Promise.all(Array.from({length:6},()=>e.service.confirm(p.id,id(),true)));
    assert.equal(new Set(results.map(r=>r.receipt.receipt_id)).size,1);assert.equal(count(e,"loopp_demo_refunds"),1);
  }finally{e.close();}
});
test("one request ID cannot commit two different proposals under concurrent requests",async()=>{
  const e=await setup();try{
    e.db.exec("UPDATE loopp_demo_cases SET duplicate_verified=1 WHERE case_id='LP-1043'");
    const one=(await e.service.review("LP-1042","ORD-2042")).proposal,two=(await e.service.review("LP-1043","ORD-2043")).proposal,request=id();
    await Promise.all([e.service.confirm(one.id,request,true),e.service.confirm(two.id,request,true)]);
    assert.equal(count(e,"loopp_demo_refunds"),1);assert.equal(count(e,"loopp_demo_action_requests"),1);
  }finally{e.close();}
});
test("lost acknowledgement and a restarted service reconcile committed outcome without replay",async()=>{
  const e=await setup();try{
    const p=(await e.service.review("LP-1042","ORD-2042")).proposal,request=id();e.loseNextAck();
    const result=await e.service.confirm(p.id,request,true);assert.equal(result.status,"committed");
    const restored=new DemoWorkflow(e.binding,A,()=>clock+12*60000);
    assert.equal((await restored.confirm(p.id,request,true)).receipt.receipt_id,result.receipt.receipt_id);assert.equal(count(e,"loopp_demo_refunds"),1);
  }finally{e.close();}
});
test("cancellation after dispatch reports the committed effect rather than claiming rollback",async()=>{
  const e=await setup();try{
    const p=(await e.service.review("LP-1042","ORD-2042")).proposal,controller=new AbortController();
    e.onCommit(()=>controller.abort());const result=await e.service.confirm(p.id,id(),true,controller.signal);
    assert.equal(result.status,"committed");assert.equal(count(e,"loopp_demo_refunds"),1);
  }finally{e.close();}
});
test("failure of receipt audit rolls back the entire batch, including refund and request",async()=>{
  const e=await setup();try{
    const p=(await e.service.review("LP-1042","ORD-2042")).proposal;
    e.db.exec("CREATE TRIGGER reject_commit BEFORE INSERT ON loopp_demo_action_audit WHEN NEW.step='commit_receipt' BEGIN SELECT RAISE(ABORT,'synthetic transaction failure'); END");
    assert.equal((await e.service.confirm(p.id,id(),true)).receipt,undefined);
    assert.equal(count(e,"loopp_demo_refunds"),0);assert.equal(count(e,"loopp_demo_action_requests"),0);
  }finally{e.close();}
});
test("a newly numbered reconciliation request cannot later approve another proposal",async()=>{
  const e=await setup();try{
    const one=(await e.service.review("LP-1042","ORD-2042")).proposal;
    await e.service.confirm(one.id,id(),true);
    const retry=id();await e.service.confirm(one.id,retry,true);
    const two=(await e.service.review("LP-1043","ORD-2043")).proposal;
    assert.equal((await e.service.confirm(two.id,retry,true)).status,"request_id_conflict");
    assert.equal(count(e,"loopp_demo_handoffs"),0);
  }finally{e.close();}
});
test("an uncertain commit never claims that no action happened",()=>{
  const text=workflowText({status:"not_committed_or_unknown_reconcile_required",trace:[]});
  assert.match(text,/not yet verified/);assert.doesNotMatch(text,/No action was executed/);
});

test("truthy text, absent or object confirmation can never commit a refund or bind a request",async()=>{
 const e=await setup();try{const p=(await e.service.review('LP-1042','ORD-2042')).proposal;
 for(const value of [undefined,null,false,0,1,'true','yes',{confirmed:true},[]]){
  assert.equal((await e.service.confirm(p.id,id(),value)).status,'explicit_confirmation_required');
  assert.equal(count(e,'loopp_demo_refunds'),0);assert.equal(count(e,'loopp_demo_action_requests'),0);
 }
 assert.equal((await e.service.confirm(p.id,id(),true)).status,'committed');assert.equal(count(e,'loopp_demo_refunds'),1);
 }finally{e.close();}
});
