import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { TurnLedger, previewTurnLimit, previewVoiceStartLimit, previewCallMilliseconds, contextualPolicyQuery, spokenPolicyText, sessionConnection } from "../src/conversation.ts";

function open(filename = ":memory:") {
  const db = new DatabaseSync(filename);
  const sql = { exec(query, ...bindings) {
    const statement = db.prepare(query);
    const rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
    return { toArray: () => rows };
  } };
  return { ledger: new TurnLedger(sql), close: () => db.close() };
}
const one = "10000000-0000-4000-8000-000000000001";
const two = "10000000-0000-4000-8000-000000000002";
test("a room's Markdown keeps the full chat prefix when voice starts and a new room starts empty", () => {
  const room=open(), other=open();
  try {
    assert.equal(room.ledger.dentalTranscript(),"");
    const turns=Array.from({length:9},(_,i)=>"chat turn "+i);
    for(const content of turns) room.ledger.recordMessage("user",content,one,"chat");
    const prefix=room.ledger.dentalTranscript();
    for(const content of turns) assert.ok(prefix.includes("> "+content+"\n"));
    room.ledger.recordMessage("user","Actually, change that to two in the afternoon.",two,"voice");
    const full=room.ledger.dentalTranscript();
    assert.equal(full,prefix+"## user (voice)\n\n> Actually, change that to two in the afternoon.\n\n");
    assert.equal(room.ledger.dentalTranscript(),full);
    assert.equal(other.ledger.dentalTranscript(),"");
  } finally {room.close();other.close();}
});
test("message source correlation preserves exact repeated turns and leaves legacy or mismatched suffix unlinked",()=>{
 const {ledger,close}=open();try{
  const messages=[{role:'user',content:'repeat'},{role:'assistant',content:'same'},{role:'user',content:'repeat'},{role:'assistant',content:'same'}];
  ledger.recordMessage('user','repeat',one,'chat');ledger.recordMessage('assistant','same',one,'chat');
  ledger.recordMessage('user','repeat',two,'voice');ledger.recordMessage('assistant','same',two,'voice');
  const linked=ledger.messageContext(messages);assert.deepEqual(linked.map(m=>m.requestId),[one,one,two,two]);assert.equal(linked[3].source,'voice');
  assert.equal(ledger.messageContext([{role:'assistant',content:'untracked legacy'}])[0].requestId,undefined);
  assert.deepEqual(ledger.messageContext(messages.slice(2)).map(m=>m.requestId),[two,two]);
 }finally{close();}
});

test("duplicate pending/completed requests reuse one receipt; conflicting reuse and parallel turns reject", () => {
  const { ledger, close } = open();
  try {
    assert.equal(ledger.reserve(one,"chat","first private question").kind,"accepted");
    assert.equal(ledger.reserve(one,"chat","first private question").kind,"duplicate");
    assert.equal(ledger.reserve(one,"chat","different question").kind,"conflict");
    assert.equal(ledger.reserve(two,"chat","second question").kind,"busy");
    assert.equal(ledger.prepare(one,{ kind:"clarification" }),true);
    assert.equal(ledger.finish(one,"completed",{ pendingQuestion:"first private question" }),true);
    assert.equal(ledger.reserve(one,"chat","first private question").kind,"duplicate");
    assert.equal(ledger.receipts().length,1);
    assert.equal(ledger.reserve(two,"voice","account data export").kind,"accepted");
    assert.equal(ledger.context.pendingQuestion,"first private question");
  } finally { close(); }
});

test("interrupted turns cannot complete late or replace committed clarification context", () => {
  const { ledger, close } = open();
  try {
    ledger.reserve(one,"chat","original");ledger.finish(one,"completed",{ pendingQuestion:"original" });
    ledger.reserve(two,"voice","correction");ledger.finish(two,"interrupted");
    assert.equal(ledger.prepare(two,{ forged:"late provider result" }),false);
    assert.equal(ledger.finish(two,"completed",{ lastQuery:"stale answer" }),false);
    assert.deepEqual(ledger.context,{ pendingQuestion:"original" });
  } finally { close(); }
});

test("a saved timeout reply does not replace the last completed assistant question", () => {
  const { ledger, close } = open();
  try {
    assert.equal(ledger.latestCompletedReply(), undefined);
    ledger.reserve(one, "chat", "Please check next Tuesday");
    ledger.recordMessage("assistant", "What time works?", one, "chat");
    ledger.finish(one, "completed");
    ledger.reserve(two, "chat", "7am");
    ledger.recordMessage("assistant", "That check timed out.", two, "chat");
    ledger.finish(two, "failed");
    assert.equal(ledger.latestCompletedReply(), "What time works?");
  } finally { close(); }
});

test("only the immediately preceding completed offer carries its booking identity", () => {
  const {ledger,close}=open();
  const correction="10000000-0000-4000-8000-000000000003";
  try {
    ledger.reserve(one,"voice","Tuesday");
    ledger.recordMessage("user","Tuesday",one,"voice");
    ledger.recordCompletedDentalOffer(one,"proposal",1);
    assert.equal(ledger.previousCompletedDentalOffer(two),undefined);
    ledger.recordMessage("assistant","First offer",one,"voice");
    ledger.finish(one,"completed");
    ledger.recordCompletedDentalOffer(one,"proposal",1);
    assert.deepEqual({...ledger.previousCompletedDentalOffer(two)},{requestId:one,proposalId:"proposal",revision:1});
    ledger.reserve(two,"voice","Thursday");
    ledger.recordMessage("user","Thursday",two,"voice");
    assert.equal(ledger.previousCompletedDentalOffer(correction),undefined);
    ledger.recordMessage("assistant","A different way to offer Thursday",two,"voice");
    ledger.finish(two,"completed");
    ledger.recordCompletedDentalOffer(two,"proposal",2);
    ledger.reserve(correction,"chat","Yes");
    ledger.recordMessage("user","Yes",correction,"chat");
    assert.deepEqual({...ledger.previousCompletedDentalOffer(correction)},{requestId:two,proposalId:"proposal",revision:2});
  } finally {close();}
});

test("fresh SQLite connection preserves terminal receipts; pending work recovers without replay", async () => {
  const dir = await mkdtemp(join(tmpdir(),"loopp-session-"));
  try {
    let opened = open(join(dir,"room.sqlite"));
    opened.ledger.reserve(one,"chat","completed");opened.ledger.finish(one,"completed",{ lastQuery:"completed" });
    opened.ledger.reserve(two,"voice","pending");opened.close();
    opened = open(join(dir,"room.sqlite"));
    assert.equal(opened.ledger.recover(),1);
    assert.equal(opened.ledger.receipt(two).status,"interrupted");
    assert.equal(opened.ledger.reserve(one,"chat","completed").kind,"duplicate");
    assert.deepEqual(opened.ledger.context,{lastQuery:"completed"});opened.close();
  } finally {
    assert.equal(dirname(resolve(dir)),resolve(tmpdir()));
    assert.ok(basename(dir).startsWith("loopp-session-"));
    await rm(dir,{recursive:true,force:true});
  }
});

test("room ledgers isolate history, context and request-ID namespaces", () => {
  const a = open(), b = open();
  try {
    a.ledger.reserve(one,"chat","synthetic private marker A");a.ledger.finish(one,"completed",{pendingQuestion:"A"});
    assert.equal(b.ledger.receipts().length,0);
    assert.deepEqual(b.ledger.context,{});
    assert.equal(b.ledger.reserve(one,"chat","synthetic private marker B").kind,"accepted");
    assert.equal(a.ledger.receipt(one).input,"synthetic private marker A");
  } finally { a.close();b.close(); }
});

test("context resolves short follow-ups; unrelated questions remain independent and speech omits URLs", () => {
  assert.match(contextualPolicyQuery("account data",{pendingQuestion:"downloadable files after cancellation"}),/Previous question/);
  assert.match(contextualPolicyQuery("What was that limit again?",{lastQuery:"account export",topics:["Data export"]}),/account export/);
  assert.match(contextualPolicyQuery("Sorry. Just tell me how many days.",{lastQuery:"annual trial subscription",topics:["Annual trial refunds"]}),/annual trial subscription/);
  assert.equal(contextualPolicyQuery("How many days for a duplicate charge refund?",{lastQuery:"account export"}),"How many days for a duplicate charge refund?");
  assert.equal(contextualPolicyQuery("When is live support open?",{lastQuery:"account export"}),"When is live support open?");
  assert.equal(spokenPolicyText("## Data export\n\nExport lasts 60 days.\n[Subscription v2.0](/api/policy-sources/subscription/2.0#L1-L3)"),"Export lasts 60 days.");
});

test("retrieval preserves a trailing original condition even after a long clarification",()=>{
  const original="Does the policy cover "+"synthetic cargo ".repeat(50)+"only when loss insurance lasts ninety years?";
  const followup="I mean account exports. "+"A fictional clarification. ".repeat(30);
  const state={pendingQuestion:original,policyReview:{id:crypto.randomUUID(),question:original,reason:"insufficient_support"}};
  const query=contextualPolicyQuery(followup,state);assert.ok(query.includes(original));assert.ok(query.includes(followup));assert.match(query,/loss insurance lasts ninety years/);
});

test("expired connections cannot emit late private text or audio even if idle cleanup is delayed", () => {
  let now=10;const sent=[],closed=[];
  const connection={state:{expiresAt:20},send(data){sent.push(data);},close(code){closed.push(code);}};
  const secured=sessionConnection(connection,()=>now);
  secured.send("allowed before expiry");now=21;
  secured.send("late private reply");secured.send(new ArrayBuffer(4));
  assert.deepEqual(sent,["allowed before expiry"]);
  assert.deepEqual(closed,[1008,1008]);
});

test("a signing-key rotation invalidates already attached connections", () => {
  const sent=[],closed=[];
  const connection={state:{expiresAt:100,sessionKeyId:"old"},send(data){sent.push(data);},close(code){closed.push(code);}};
  sessionConnection(connection,()=>10,"new").send("private history");
  assert.deepEqual(sent,[]);assert.deepEqual(closed,[1008]);
});

test("preview AI turn cap stays eight by default and accepts only a trusted bounded extension",()=>{
  for(const invalid of [undefined,"", "7","13","Infinity","not-a-number"])assert.equal(previewTurnLimit(invalid),8);assert.equal(previewTurnLimit("12"),12);
  const db=new DatabaseSync(":memory:"),sql={exec(query,...args){const s=db.prepare(query),rows=s.columns().length?s.all(...args):(s.run(...args),[]);return{toArray:()=>rows};}};let now=0;
  try{const normal=new TurnLedger(sql,()=>now);for(let n=0;n<8;n++){const request=crypto.randomUUID();assert.equal(normal.reserve(request,"chat","bounded "+n).kind,"accepted");normal.finish(request,"completed");now+=60001;}assert.equal(normal.reserve(crypto.randomUUID(),"chat","ninth").kind,"limit");
    const extended=new TurnLedger(sql,()=>now,12);for(let n=8;n<12;n++){const request=crypto.randomUUID();assert.equal(extended.reserve(request,"chat","bounded "+n).kind,"accepted");extended.finish(request,"completed");now+=60001;}assert.equal(extended.reserve(crypto.randomUUID(),"chat","thirteenth").kind,"limit");
  }finally{db.close();}
});

test("AI exhaustion still allows bounded explicit confirmations and duplicate receipt reconciliation",()=>{
 const db=new DatabaseSync(":memory:"),sql={exec(query,...args){const s=db.prepare(query),rows=s.columns().length?s.all(...args):(s.run(...args),[]);return{toArray:()=>rows};}};let now=0;
 try{const ledger=new TurnLedger(sql,()=>now);for(let i=0;i<8;i++){const id=crypto.randomUUID();assert.equal(ledger.reserve(id,'chat','question '+i).kind,'accepted');ledger.finish(id,'completed');now+=60001;}
  assert.equal(ledger.reserve(crypto.randomUUID(),'chat','new AI question').kind,'limit');let first;
  for(let i=0;i<32;i++){const id=crypto.randomUUID();first??=id;assert.equal(ledger.reserve(id,'chat','explicit reviewed action '+i,{read:false}).kind,'accepted');ledger.finish(id,'completed');}
  assert.equal(ledger.reserve(crypto.randomUUID(),'chat','another action',{read:false}).kind,'limit');
  assert.equal(ledger.reserve(first,'chat','explicit reviewed action 0',{read:false}).kind,'duplicate');assert.equal(ledger.reserve(crypto.randomUUID(),'chat','new AI question').kind,'limit');
 }finally{db.close();}
});

test("trusted call duration supports a five-minute hosted call and preserves defaults",()=>{
 for(const invalid of [undefined,'','0','24','301','Infinity','not-a-number','30.5'])assert.equal(previewCallMilliseconds(invalid),25000);
 assert.equal(previewCallMilliseconds('25'),25000);assert.equal(previewCallMilliseconds('45'),45000);assert.equal(previewCallMilliseconds('60'),60000);
 assert.equal(previewCallMilliseconds('300'),300000);
 assert.equal(previewCallMilliseconds(undefined,true),300000);
 assert.equal(previewCallMilliseconds('120',true),120000);
 assert.equal(previewCallMilliseconds('301',true),300000);
});


test("dental preview resumes past the old turn cap while preserving receipts and rate controls",()=>{
 assert.equal(previewTurnLimit('daily-budget'),null);
 assert.equal(previewTurnLimit(undefined,true),null);
 assert.equal(previewTurnLimit('',true),null);
 assert.equal(previewTurnLimit('8',true),8);
 assert.equal(previewVoiceStartLimit('daily-budget'),null);
 for(const value of [undefined,'','0','4','disabled','Infinity','off'])assert.equal(previewVoiceStartLimit(value),3);
 assert.equal(previewVoiceStartLimit('2'),2);
 const db=new DatabaseSync(':memory:'),sql={exec(query,...args){const s=db.prepare(query),rows=s.columns().length?s.all(...args):(s.run(...args),[]);return{toArray:()=>rows};}};let now=0;
 try{
  const bounded=new TurnLedger(sql,()=>now,12);let first;
  for(let n=0;n<12;n++){const id=crypto.randomUUID();first??=id;assert.equal(bounded.reserve(id,'chat','saved '+n).kind,'accepted');bounded.finish(id,'completed');now+=60001;}
  assert.equal(bounded.reserve(crypto.randomUUID(),'voice','after lifetime cap').kind,'limit');
  const owner=new TurnLedger(sql,()=>now,previewTurnLimit(undefined,true));
  assert.equal(owner.receipts().length,12);assert.equal(owner.reserve(first,'chat','saved 0').kind,'duplicate');
  const id=crypto.randomUUID();assert.equal(owner.reserve(id,'voice','after lifetime cap').kind,'accepted');
  assert.equal(owner.reserve(crypto.randomUUID(),'chat','concurrent').kind,'busy');owner.finish(id,'completed');
  for(let n=0;n<9;n++){const id=crypto.randomUUID();assert.equal(owner.reserve(id,'chat','more '+n).kind,'accepted');owner.finish(id,'completed');}
  assert.equal(owner.reserve(crypto.randomUUID(),'chat','too fast').kind,'rate_limited');assert.equal(owner.receipts().length,22);
 }finally{db.close();}
});
