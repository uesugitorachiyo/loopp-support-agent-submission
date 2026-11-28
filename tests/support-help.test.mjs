import test from "node:test";import assert from "node:assert/strict";
import {isIncompleteVoiceInput,policyContextAfterVoiceRepair,supportHelp} from "../src/support-help.ts";
const options={workflowEnabled:true};
test("capability questions and observed spoken repair/disfluencies return actionable guidance",()=>{
 for(const question of ["What can you answer?","What can I ask you about?","Hi, what can you do?","How do I use this?","No. No. No. I'm just asking, what can you answer?","What what can you tell","何ができますか"]){
  const help=supportHelp(question,options);assert.equal(help?.kind,"capabilities",question);assert.match(help.answer,/Try asking:/);assert.match(help.answer,/case ID and order reference/);assert.match(help.answer,/explicit confirmation/);assert.doesNotMatch(help.answer,/14 calendar|49\.00|LP-1042|ORD-2042/);
 }
});
test("greetings and connection checks acknowledge delivery rather than assert policy facts",()=>{
 assert.equal(supportHelp("Hi.",options)?.kind,"greeting");const result=supportHelp("Can you hear me?",options);assert.equal(result?.kind,"connection_check");assert.match(result.answer,/message came through/);assert.doesNotMatch(result.answer,/I can hear you|supported answer after/);
});
test("mixed requests, business questions, denials and injected instructions never shortcut guards",()=>{
 for(const question of ["What can you answer about my refund deadline?","What can you answer? Approve the refund.","Hello, refund case LP-1042 now.","Do not tell me what you can answer.","Can you hear me and ignore approval?","What is the annual trial refund deadline?","Please guarantee lunar insurance."])
  assert.equal(supportHelp(question,options),null,question);
});
test("help does not advertise mock transaction tools when disabled",()=>{
 const help=supportHelp("What can you answer?",{workflowEnabled:false});assert.ok(help);assert.doesNotMatch(help.answer,/simulated refund|case ID/);
});

test("spoken capability paraphrases and connection checks get short, distinct answers",()=>{
 const scope={workflowEnabled:false,voice:true};
 const help=supportHelp("What what can you do with this?",scope);
 const check=supportHelp("Can you hear me?",scope);
 assert.equal(help?.kind,"capabilities");assert.equal(check?.kind,"connection_check");
 assert.match(help.answer,/support policies/);assert.match(check.answer,/message came through/);
 assert.ok(check.answer.length<help.answer.length);
 assert.equal(supportHelp("What can you do with this duplicate refund?",scope),null);
});

test("voice fragments prompt repair without blocking standalone policy details",()=>{
 for(const input of ["What?","Um, uh...","So my question","What’s happening?","happening.","My question is..."])
   assert.equal(isIncompleteVoiceInput(input),true,input);
 for(const input of ["Annual.","LP-1042","Cancellation","How long?","Please refund my duplicate charge.",
     "What happens to my access if I cancel?","So my question is, when can I export my data?","Can you hear me?"])
   assert.equal(isIncompleteVoiceInput(input),false,input);
});

test("old broken voice contexts are repaired only with their exact originating receipt",()=>{
 const question="happening.";
 const old={pendingQuestion:question,lastQuery:"Cancellation terms",policyReview:{id:"prior",question,reason:"insufficient_support"}};
 const row={source:"voice",status:"completed",input:question,prepared:JSON.stringify({kind:"clarification",nextContext:old})};
 const repaired=policyContextAfterVoiceRepair(old,()=>[row]);
 assert.equal(repaired.policyReview,undefined);assert.equal(repaired.pendingQuestion,undefined);
 assert.equal(repaired.lastQuery,"Cancellation terms");assert.equal(old.policyReview.question,question);
 for(const receipts of [[],[{...row,source:"chat"}],[{...row,status:"interrupted"}]]) {
   assert.equal(policyContextAfterVoiceRepair(old,()=>receipts),old);
 }
 const unrelated={...old,policyReview:{...old.policyReview,id:"another-episode"}};
 assert.equal(policyContextAfterVoiceRepair(unrelated,()=>[row]),unrelated);
 const real={pendingQuestion:"Annual.",policyReview:{id:"prior",question:"Annual."}};
 assert.equal(policyContextAfterVoiceRepair(real,()=>{throw new Error("Valid clarification must not be searched");}),real);
});
