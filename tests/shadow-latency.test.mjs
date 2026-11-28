import test from 'node:test';
import assert from 'node:assert/strict';
import {recordingInference,responsiveInference} from '../src/dental/shadow-latency.ts';

test('fast reads make one request, slow reads take the first success and cancel the loser',async()=>{
 const signal=new AbortController().signal;
 let calls=0,first;
 assert.equal(await responsiveInference(async()=>++calls,signal,Date.now()+2000),1);
 const result=await responsiveInference(async(s,i)=>{
  if(i===2)return 'ready';
  first=s;return new Promise(()=>{});
 },signal,Date.now()+2000,5);
 assert.equal(result,'ready');
 assert.equal(first.aborted,true);
});
test('timeout stops the wait even if the provider ignores cancellation',async()=>{
 let calls=0;
 await assert.rejects(responsiveInference(()=>{calls++;return new Promise(()=>{})},new AbortController().signal,Date.now()+100,5),/planner_deadline/);
 assert.equal(calls,2);
 const controller=new AbortController();
 const result=responsiveInference(()=>new Promise(()=>{}),controller.signal,Date.now()+2000);
 controller.abort();
 await assert.rejects(result,{name:'AbortError'});
});

test('live voice forwards DeepSeek selection and the required reasoning setting',async()=>{
 const calls=[];
 const ai={run:async(model,body)=>{calls.push([model,body.reasoning_effort]);return {choices:[{finish_reason:"stop",message:{content:"{}"}}]};}};
 const result=await recordingInference([])(ai,"instructions",{},new AbortController().signal,300,true);
 assert.equal(result,"{}");
 assert.deepEqual(calls,[["@cf/deepseek-ai/deepseek-v4.1-flash-1017","none"]]);
});
