import {policyHTTP} from "../src/policy/http.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {MockLanguageModelV3} from "ai/test";
import {actor,workflowFixture} from "./helpers/workflow.mjs";
import alternativeFixture from "../fixtures/workflow/alternate.json" with {type:"json"};
import {runWorkflowReview,isWorkflowQuestion} from "../src/workflow/agent.ts";
import {DemoWorkflow,formatMinorAmount,workflowText} from "../src/workflow/store.ts";
import {workflowHTTP} from "../src/workflow/http.ts";
import {extractReferences,validReference} from "../src/workflow/references.ts";
import {withRefundRule,ruleJSON,extractRefundRule} from "../src/policy/refund-rules.ts";
import {ingestPolicies,newMeter,searchPolicies} from "../src/policy/store.ts";
import {renderSelection} from "../src/policy/chunks.ts";
import {supportConfig} from "../src/support-config.ts";

const clock=Date.parse("2026-11-24T12:00:00Z"),id=()=>crypto.randomUUID();
function alternative(days=30){const f=structuredClone(alternativeFixture);f.rule.reportWindowDays=days;return f;}
async function replacePolicy(e,f,rule,version="8"){
  const previous=e.documents.find(d=>d.id===f.policy.id&&d.effectiveTo===null);
  const next=withRefundRule({...f.policy,version,effectiveFrom:"2026-11-24"},rule);
  const documents=e.documents.map(d=>d===previous?{...d,effectiveTo:"2026-11-24"}:d).concat(next);
  await ingestPolicies({POLICY_DB:e.binding},documents,"2026-11-24",newMeter());e.documents=documents;return next;
}
const review=e=>e.service.review("TKT_876543","INV_A730");

test("data-only window reversal and changed policy title/heading use the same SDK tool registry",async()=>{
  const f=alternative(),e=await workflowFixture(f);try{
    assert.equal((await review(e)).proposal.kind,"handoff");
    await replacePolicy(e,f,{...f.rule,reportWindowDays:45});
    const received=[];const model=new MockLanguageModelV3({doGenerate:async options=>{
      received.push(options);const name=options.tools[0].name,args=name==="verify_customer_account"?{case_id:"TKT_876543",order_reference:"INV_A730",human_review:false}:name==="prepare_resolution"?{human_review:false}:{};
      return{content:[{type:"tool-call",toolCallId:id(),toolName:name,input:JSON.stringify(args)}],finishReason:{unified:"tool-calls",raw:"tool_calls"},usage:{inputTokens:{total:1},outputTokens:{total:1}},warnings:[]};
    }});
    const result=await runWorkflowReview(model,e.service,"Review my duplicate payment for case TKT_876543 order INV_A730.",new AbortController().signal);
    assert.deepEqual(received.map(x=>x.tools[0].name),["verify_customer_account"]);
    assert.equal(result.review.proposal.kind,"refund");assert.equal(result.review.proposal.amount,12500);assert.equal(result.review.proposal.currency,"JPY");assert.equal(result.review.proposal.currency_exponent,0);
    assert.match(result.answer,/JPY 12500 refund/);assert.match(result.answer,/NebulaDock service terms v8/);assert.match(result.review.proposal.policy_url,/nebula-terms\/8#L\d+-L\d+/);
    assert.equal(e.count("loopp_demo_refunds"),0);const p=result.review.proposal;assert.equal((await e.service.confirm(p.id,id(),false)).receipt,undefined);
    const done=await e.service.confirm(p.id,id(),true);assert.equal(done.receipt.amount,12500);assert.match(workflowText(done),/JPY 12500 for/);assert.equal(e.count("loopp_demo_refunds"),1);
    const retry=await e.service.confirm(p.id,id(),true);assert.equal(retry.receipt.receipt_id,done.receipt.receipt_id);assert.equal(e.count("loopp_demo_refunds"),1);
  }finally{e.close();}
});
test("replacement policy blocks an old eligible approval even when its monetary amount stays unchanged",async()=>{
  const f=alternative(45),e=await workflowFixture(f);try{
    const old=(await review(e)).proposal;assert.equal(old.kind,"refund");
    await replacePolicy(e,f,{...f.rule,reportWindowDays:5});
    assert.equal((await e.service.confirm(old.id,id(),true)).status,"policy_changed_or_unavailable");assert.equal(e.count("loopp_demo_refunds"),0);assert.equal(e.count("loopp_demo_action_requests"),0);
    assert.equal((await review(e)).proposal.kind,"handoff");
    const restored=new DemoWorkflow(e.binding,actor,()=>clock);assert.equal((await restored.confirm(old.id,id(),true)).status,"approval_basis_changed");assert.equal(e.count("loopp_demo_refunds"),0);
  }finally{e.close();}
});
test("customer replacement and still-eligible changes require a new approval without trusting revision increments",async()=>{
  for(const change of ["amount=13000","tier='enterprise'","contract_status='renewing'","charge_day='2026-10-16'","original_charge='different-original'"]){
    const e=await workflowFixture(alternative(45));try{
      const old=(await review(e)).proposal;
      if(change.startsWith("tier=")){e.db.exec("UPDATE loopp_demo_accounts SET tier='unlisted'");assert.equal((await e.service.confirm(old.id,id(),true)).status,"approval_basis_changed");e.db.exec("UPDATE loopp_demo_accounts SET tier='enterprise'");}
      else e.db.exec("UPDATE "+(change.startsWith("contract_status")?"loopp_demo_accounts":"loopp_demo_cases")+" SET "+change);
      assert.equal((await e.service.confirm(old.id,id(),true)).receipt,undefined,change);assert.equal(e.count("loopp_demo_refunds"),0,change);
      const fresh=(await review(e)).proposal;assert.equal(fresh.kind,"refund");assert.notEqual(fresh.id,old.id);assert.equal((await e.service.confirm(fresh.id,id(),false)).receipt,undefined);assert.equal((await e.service.confirm(fresh.id,id(),true)).receipt.kind,"refund");assert.equal(e.count("loopp_demo_refunds"),1);
    }finally{e.close();}
  }
});
test("a data-only eligibility list change reverses the action while prior approval cannot be reused",async()=>{
  const f=alternative(45),e=await workflowFixture(f);try{
    const old=(await review(e)).proposal;e.db.exec("UPDATE loopp_demo_accounts SET tier='partner'");assert.equal((await review(e)).proposal.kind,"handoff");
    await replacePolicy(e,f,{...f.rule,eligibleTiers:["partner"]});
    assert.equal((await e.service.confirm(old.id,id(),true)).receipt,undefined);assert.equal(e.count("loopp_demo_refunds"),0);
    const fresh=(await review(e)).proposal;assert.equal(fresh.kind,"refund");assert.notEqual(fresh.id,old.id);assert.equal((await e.service.confirm(fresh.id,id(),true)).receipt.kind,"refund");
  }finally{e.close();}
});
test("rule projection tampering, missing metadata and ambiguous sources fail closed",async()=>{
  for(const corrupt of [
    "UPDATE loopp_refund_rules SET rule_json=json_set(rule_json,'$.reportWindowDays',100)",
    "UPDATE loopp_refund_rules SET source_hash='invalid'",
    "UPDATE loopp_policy_documents SET body=body||'tampered' WHERE document_id='nebula-terms'",
    "DELETE FROM loopp_refund_rules WHERE rule_set='nebula-dock'"
  ]){const e=await workflowFixture(alternative(45));try{const old=(await review(e)).proposal;e.db.exec(corrupt);assert.equal((await review(e)).proposal.kind,"handoff");assert.equal((await e.service.confirm(old.id,id(),true)).receipt,undefined);assert.equal(e.count("loopp_demo_refunds"),0);}finally{e.close();}}
  const f=alternative(45),e=await workflowFixture(f);try{
    const old=(await review(e)).proposal;const extra=withRefundRule({...f.policy,id:"competing-terms"},f.rule);
    await ingestPolicies({POLICY_DB:e.binding},[...e.documents,extra],"2026-11-24",newMeter());
    assert.equal((await review(e)).proposal.kind,"handoff");assert.equal((await e.service.confirm(old.id,id(),true)).receipt,undefined);assert.equal(e.count("loopp_demo_refunds"),0);
  }finally{e.close();}
});
test("changes between preflight and transactional dispatch cannot commit a stale refund",async()=>{
  for(const mutation of ["UPDATE loopp_demo_accounts SET contract_status='renewing'","UPDATE loopp_demo_cases SET charge_day='2026-10-16'","UPDATE loopp_refund_rules SET rule_json=json_set(rule_json,'$.reportWindowDays',100)","UPDATE loopp_policy_documents SET body=body||'changed' WHERE document_id='nebula-terms'"]){
    const e=await workflowFixture(alternative(45));try{
      const p=(await review(e)).proposal,prepare=e.binding.prepare.bind(e.binding),batch=e.binding.batch.bind(e.binding),sqls=new WeakMap();let injected=false;
      e.binding.prepare=sql=>{const s=prepare(sql);sqls.set(s,sql);return s;};e.binding.batch=async statements=>{if(!injected&&statements.some(s=>sqls.get(s)?.startsWith("INSERT INTO loopp_demo_refunds"))){injected=true;e.db.exec(mutation);}return batch(statements);};
      const result=await e.service.confirm(p.id,id(),true);assert.equal(injected,true);assert.equal(result.receipt,undefined,mutation);assert.equal(result.status,"approval_basis_changed");assert.equal(e.count("loopp_demo_refunds"),0);assert.equal(e.count("loopp_demo_action_requests"),0);
    }finally{e.close();}
  }
});
test("alternate identifiers stay actor-scoped and unsafe or ambiguous references do not reach model tools",async()=>{
  assert.deepEqual(extractReferences("Review case TKT_876543 order INV_A730."),{caseId:"TKT_876543",orderReference:"INV_A730"});
  assert.deepEqual(extractReferences("Review LP-1042 ORD-2042"),{caseId:"LP-1042",orderReference:"ORD-2042"});
  assert.equal(extractReferences("case A123 order B456")?.caseId,"A123");
  for(const input of ["LP-1042 LP-1043 ORD-2042","yes","case one order two order three"])assert.equal(extractReferences(input),undefined);
  for(const v of ["bad' OR 1=1","../case","has space","x".repeat(65),"æ—¥æœ¬èªž"])assert.equal(validReference(v),false);
  assert.equal(isWorkflowQuestion("How many days for an annual trial refund?"),false);
  const e=await workflowFixture(alternative(45));try{
    const other=new DemoWorkflow(e.binding,"50000000-0000-4000-8000-000000000002",()=>clock),p=(await review(e)).proposal;
    assert.equal((await other.review("TKT_876543","INV_A730")).proposal,undefined);assert.equal((await other.confirm(p.id,id(),true)).status,"proposal_not_found");
    assert.equal((await e.service.review("TKT_876543","INV_wrong")).proposal,undefined);
  }finally{e.close();}
});
test("changed data is retrieved from current D1 sources with new citations, without prose matching",async()=>{
  const f=alternative(),e=await workflowFixture(f);try{
    await replacePolicy(e,f,{...f.rule,reportWindowDays:45});
    for(const query of ["NebulaDock charged twice review eligibility","NebulaDock repeated payment rules"]){
      const chunks=await searchPolicies({POLICY_DB:e.binding},query,"keyword","2026-11-24",newMeter()),index=chunks.findIndex(c=>c.documentId==="nebula-terms"&&c.version==="8"&&c.text.includes('"reportWindowDays": 45'));
      assert.ok(index>=0,"current structured source retrieved for paraphrase");const answer=renderSelection(JSON.stringify({sources:[index]}),chunks);assert.equal(answer.selected.length,1);assert.match(answer.answer,/nebula-terms\/8#L/);assert.match(answer.answer,/45/);assert.doesNotMatch(answer.answer,/nebula-terms\/7#L/);
    }
    const p=(await review(e)).proposal;assert.equal(extractRefundRule(p.policy_text).rule.reportWindowDays,45);assert.equal(ruleJSON(extractRefundRule(p.policy_text).rule),e.db.prepare("SELECT rule_json FROM loopp_refund_rules WHERE document_id='nebula-terms' AND policy_version='8'").get().rule_json);
  }finally{e.close();}
});
test("ordinary workflow initialization and HTTP reads never reseed missing customers; legacy approvals fail closed",async()=>{
  const e=await workflowFixture(alternative(45));try{
    const p=(await review(e)).proposal;e.db.prepare("UPDATE loopp_demo_proposals SET basis_json='' WHERE id=?").run(p.id);assert.equal((await e.service.confirm(p.id,id(),true)).status,"approval_basis_changed");assert.equal(e.count("loopp_demo_refunds"),0);
    e.db.exec("DELETE FROM loopp_demo_cases;DELETE FROM loopp_demo_accounts");await e.service.initialize();
    const response=await workflowHTTP(new Request("http://127.0.0.1/api/demo-workflow",{method:"POST",headers:{Origin:"http://127.0.0.1"},body:JSON.stringify({operation:"review",caseId:"LP-1042",orderReference:"ORD-2042"})}),e.binding,actor);
    assert.equal((await response.json()).proposal,undefined);assert.equal(e.count("loopp_demo_cases"),0);assert.equal(e.count("loopp_demo_accounts"),0);
  }finally{e.close();}
});
test("malformed rule metadata is rejected before ingestion and branding is bounded configuration",async()=>{
  const f=alternative(),e=await workflowFixture(f);try{
    const before=e.count("loopp_policy_documents"),invalid={...f.policy,id:"bad-rules",version:"99",body:withRefundRule(f.policy,f.rule).body.replace('"reportWindowDays": 30','"reportWindowDays": -1')};
    await assert.rejects(()=>ingestPolicies({POLICY_DB:e.binding},[...e.documents,invalid],"2026-11-24",newMeter()),/structured refund rule/);assert.equal(e.count("loopp_policy_documents"),before);
    assert.deepEqual(supportConfig(JSON.stringify({brand:"NebulaDock",product:"Cargo support",language:"en-US"})),{brand:"NebulaDock",product:"Cargo support",language:"en-US"});assert.equal(supportConfig({brand:"<script>",product:"",language:"en"}).brand,"Support");assert.equal(formatMinorAmount(12500,0),"12500");
  }finally{e.close();}
});

test("local admin ingestion requires an explicit bounded snapshot and preserves access boundaries",async()=>{
  const e=await workflowFixture(alternative());try{
    const headers={Origin:"http://127.0.0.1","X-Loopp-Test-Key":"synthetic-local-test-code"},env={POLICY_DB:e.binding,TEST_ACCESS_KEY:"synthetic-local-test-code",POLICY_ADMIN_ENABLED:"local-only"};
    const req=(body,extra={})=>new Request("http://127.0.0.1/api/policies/ingest",{method:"POST",headers:{...headers,...extra},body});
    const before=e.count("loopp_policy_documents");assert.equal((await policyHTTP(req(""),env)).status,400);assert.equal((await policyHTTP(req(JSON.stringify({documents:e.documents}),{"X-Loopp-Test-Key":"wrong"}),env)).status,403);
    assert.equal((await policyHTTP(new Request("https://example.invalid/api/policies/ingest",{method:"POST",headers:{...headers,Origin:"https://example.invalid"},body:JSON.stringify({documents:e.documents})}),env)).status,403);
    const accepted=await policyHTTP(req(JSON.stringify({documents:e.documents})),env);assert.equal(accepted.status,200);assert.equal((await accepted.json()).meter.embeddingRequests,0);assert.equal(e.count("loopp_policy_documents"),before);
  }finally{e.close();}
});
