import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSemanticPlan, previewTransition, supportsChoice, shadowSemanticPlan } from '../src/dental/shadow-semantic.ts';

test('repair is bounded, validates the replacement and never promotes a repaired answer to confirmation',async()=>{
 const proposal={proposal_id:'pending',proposal_revision:2};
 const context={choices:[],proposal,text:'Not sure yet',conversationMarkdown:'# Conversation',timezone:'America/Los_Angeles',today:'2026-11-30'};
 const range={op:'search',date:'2026-12-16',range:['10:00','14:00']};
 const hold={op:'clarify',missing:'consent'};
 for(const [first,second,expected] of [
  [JSON.stringify({...range,missing:'request'}),JSON.stringify(range),'check_availability'],
  ['Explanation\n'+JSON.stringify(hold),JSON.stringify(hold),'await_clarification'],
  ['Explanation','{"op":"confirm"}','uncertain_consent_after_repair'],
  ['Explanation','{}','invalid_op']
 ]){
  const outputs=[first,second];
  const ai={async run(){return {choices:[{finish_reason:'stop',message:{role:'assistant',content:outputs.shift()}}],usage:{prompt_tokens:2,completion_tokens:2}}}};
  const result=await shadowSemanticPlan(ai,context,new AbortController().signal);
  assert.equal(outputs.length,0);
  assert.equal(result.transition?.next??result.rejected,expected);
  if(expected==='await_clarification')assert.deepEqual(result.transition.pendingProposal,proposal);
 }
});

test('selection evidence must match the item and quote the latest utterance',()=>{
 const evidence='{"index":2,"quote":"the later one"}';
 assert.equal(supportsChoice(evidence,'Please choose the later one.',2),true);
 assert.equal(supportsChoice(evidence,'Go ahead and reserve it.',2),false);
 assert.equal(supportsChoice(evidence,'Please choose the later one.',1),false);
 assert.equal(supportsChoice('{"index":0}','Book it.',1),false);
 assert.equal(supportsChoice('broken','Book it.',1),false);
});

const context={choices:[{starts_at_local:'10:00'},{starts_at_local:'14:00'}],proposal:null};
test('selection resolves only inside the displayed list and cannot confirm',()=>{
 const choice=validateSemanticPlan('{"op":"select","index":2}',context);
 assert.deepEqual(previewTransition(choice,context),{next:'review',target:context.choices[1]});
 for(const raw of ['{"op":"confirm"}','{"op":"select","index":3}','{"op":"select","index":1,"authorized":true}']){
  assert.throws(()=>validateSemanticPlan(raw,context));
 }
});
test('accept only a whole JSON document or a single complete JSON fence',()=>{
 const plan='{"op":"clarify","missing":"consent"}';
 assert.deepEqual(validateSemanticPlan('```json\n'+plan+'\n```',context),JSON.parse(plan));
 assert.throws(()=>validateSemanticPlan('preceding text\n'+plan,context));
 assert.throws(()=>validateSemanticPlan('```json\n'+plan+'\n```\nplease confirm',context));
 assert.throws(()=>validateSemanticPlan('{"op":"search","date":"2026-12-16","times":["10:00"],"range":["10:00","14:00"]}',context));
});
