import test from "node:test";
import assert from "node:assert/strict";
import {reviewWorkflowTurn} from "../src/workflow/agent.ts";
test("missing, ambiguous and affirmative-only input cannot invoke an AI or execution tool",async()=>{
  let calls=0;const forbidden={run(){calls++;throw Error("Unexpected inference");}};
  for(const text of ["Refund my order now","yes, confirm it","LP-1042","LP-1042 LP-1043 ORD-2042","LP-1042 ORD-2042 ORD-2043"]){
    const result=await reviewWorkflowTurn(forbidden,{},text,new AbortController().signal);
    assert.equal(result.review.status,"reference_required");assert.equal(result.usage,undefined);
  }
  assert.equal(calls,0);
});

test("structured review disables thinking, bounds tool output and rejects a truncated/missing tool sequence",async()=>{
 let calls=0;
 const binding={async run(model,input){calls++;assert.equal(input.max_tokens,128);assert.equal(input.chat_template_kwargs.enable_thinking,false);return{choices:[{message:{role:'assistant',content:''},finish_reason:'length'}],usage:{prompt_tokens:10,completion_tokens:128}};}};
 await assert.rejects(()=>reviewWorkflowTurn(binding,{},'Review case LP-1042 order ORD-2042.',new AbortController().signal),error=>error.name==='WorkflowToolFailure');
 assert.equal(calls,1);
});
