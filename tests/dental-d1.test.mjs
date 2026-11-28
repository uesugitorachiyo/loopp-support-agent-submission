import assert from "node:assert/strict";
import test from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { DentalStore } from "../src/dental/store.ts";
import { dentalConversation } from "../src/dental/agent.ts";
import { bookingEvidence } from "./helpers/dental.mjs";

test("Local workerd D1 commits occupancy and rejects policy retirement inside the transaction",async t=>{
  const mf=new Miniflare(convertV4MiniflareOptions({
    cf:false,workers:[{name:"dental-d1-test",modules:true,script:"export default {fetch(){return new Response()}}",
      compatibilityDate:"2026-11-24",d1Databases:{DB:"dental-only"}}]
  }));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database("DB","dental-d1-test");
  let beforeBatch;
  const session=db.withSession("first-primary");
  const binding={
    prepare:sql=>session.prepare(sql),
    async batch(statements) {
      if(beforeBatch) {const change=beforeBatch;beforeBatch=undefined;await change();}
      return session.batch(statements);
    }
  };
  const store=new DentalStore(binding,{patientId:"pat_demo_member_01",conversationId:"local-d1",expiresAt:Date.now()+60000},()=>new Date("2026-11-30T17:00:00Z"));
  await store.initialize();
  const thursday = new DentalStore(binding, {
    patientId:"pat_demo_member_01", conversationId:"relative-date", expiresAt:Date.now()+60000
  }, () => new Date("2026-11-26T16:00:00-08:00"));
  await thursday.initialize();
  let state = {}, previousCompletedReply;
  async function mondayTurn(text) {
    const eventId = await thursday.finalInput(await thursday.startInput(), text);
    const chunks = [];
    for await (const part of dentalConversation({
      ai:{run(){ assert.fail("Resolving the date and time should not call the model"); }},
      store:thursday, eventId, text, today:"2026-11-26", previousCompletedReply,
      requestId:crypto.randomUUID(), history:[], state, signal:new AbortController().signal,
      assertCurrent(){}, publish(){}, registered(){ assert.fail("Search should not register a booking"); },
      save(data){ state=data.state; },
      async retrieve(){ return (await bookingEvidence({binding:db},thursday)).sources; }
    })) chunks.push(part);
    previousCompletedReply=chunks.join("");
    return previousCompletedReply;
  }
  assert.equal(await mondayTurn("I want cleaning on next Monday."),
    "Do you mean Monday, November 30? What time or time range works for you, in Pacific time?");
  assert.equal((await db.prepare("SELECT count(*) AS n FROM dental_candidates").first()).n,0);
  assert.match(await mondayTurn("10"), /AM or PM.*2026-11-30/);
  assert.match(await mondayTurn("AM"), /Monday, November 30, 2026, 10:00 AM/);
  assert.equal((await thursday.appointments()).appointments.length, 0);

  async function operation(time) {
    const e=await bookingEvidence({binding:db},store);
    const q={service_id:"routine_cleaning",date_from:"2026-12-01",date_to:"2026-12-01",limit:3,time_preferences:{not_before:time,not_after:time}};
    const [c]=(await store.search(q)).candidates;
    const p=await store.prepare(c.candidate_id,e.evidence_id);
    await store.markPresented(p.proposal_id,p.proposal_revision);
    const event=await store.finalInput(await store.startInput(),"Yes, please book that appointment.");
    return store.authorize(event,p.proposal_id,p.proposal_revision);
  }
  const op=await operation("10:00");
  const first=await store.confirm(op);
  assert.equal(first.appointment.status,"confirmed");
  assert.equal(first.occupancy_row_count,6);
  assert.equal((await store.confirm(op)).appointment.appointment_id,first.appointment.appointment_id);
  const second=await operation("14:00");
  beforeBatch=()=>db.prepare("UPDATE loopp_policy_documents SET effective_to='2026-11-30' WHERE document_id='POL-BOOKING-001'").run();
  await assert.rejects(store.confirm(second),{code:"POLICY_VERSION_MISMATCH"});
  assert.equal((await store.status(second)).status,"failed");
  assert.equal((await store.appointments()).appointments.length,1);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM dental_occupancy").first()).n,36);
});

