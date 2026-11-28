import test from "node:test";
import { DentalStore } from "../src/dental/store.ts";
import { calendarResetMode, privateCalendar, resetDemoPatient } from "../src/dental/calendar.ts";
import { calendarPreview } from "./helpers/dental-calendar-preview.ts";
import { demoPatient, demoPatientCookie } from "../src/dental/demo-session.ts";
import { sessionPayload, signature } from "../src/auth.ts";
import assert from "node:assert/strict";
import { dentalFixture, bookingEvidence } from "./helpers/dental.mjs";

const member="pat_demo_member_01",general="pat_demo_general_01";
const day="2026-12-01";
const query=(time,date=day)=>({date_from:date,date_to:date,service_id:"routine_cleaning",limit:3,time_preferences:{not_before:time,not_after:time}});
const rejected=(promise,code)=>assert.rejects(promise,e=>e.code===code);
const counts=db=>["appointments","occupancy","tickets"].map(t=>db.prepare("SELECT COUNT(*) AS n FROM dental_"+t).get().n);
async function prepare(f,s,time="10:00",pair) {
  const e=await bookingEvidence(f,s);
  const res=await s.search(query(time)), candidate=pair?res.candidates.find(c=>c.pair_id===pair):res.candidates[0];
  const proposal=await s.prepare(candidate.candidate_id,e.evidence_id);
  assert.deepEqual(await s.prepare(candidate.candidate_id,e.evidence_id),proposal);
  await s.markPresented(proposal.proposal_id,proposal.proposal_revision);
  return proposal;
}
async function grant(s,p) {
  const epoch=await s.startInput(), event=await s.finalInput(epoch,"Yes, please book the appointment you just offered.");
  return {event,op:await s.authorize(event,p.proposal_id,p.proposal_revision)};
}
test("Dental fixture materializes five appointments and thirty resource cells, scoped to their patients",async t=>{
  const f=dentalFixture(); t.after(f.close); const s=await f.store(member,"room");
  assert.deepEqual(counts(f.db),[5,30,0]); assert.deepEqual((await s.appointments()).appointments,[]);
  assert.deepEqual((await s.search(query("09:00"))).candidates,[]);
  const ten=(await s.search(query("10:00"))).candidates;
  assert.deepEqual(ten.map(c=>c.pair_id),["pair_c"]); assert.equal(ten[0].starts_at_utc,"2026-12-01T15:00:00Z");
  assert.equal(ten[0].starts_at_local,"2026-12-01T10:00:00-05:00");
  assert.deepEqual((await s.search(query("14:00"))).candidates.map(c=>c.pair_id),["pair_a","pair_b","pair_c"]);
  await rejected(f.store(general,"room"),"FORBIDDEN_OR_NOT_FOUND");
  assert.deepEqual(counts(f.db),[5,30,0]);
});
test("viewer-zone exact starts resolve to the same clinic instant across local midnight", async t=>{
  const f=dentalFixture(); t.after(f.close);
  const store=await f.store(member);
  for(const [viewerZone,date,clock] of [["America/New_York",day,"14:00"],["Asia/Tokyo","2026-12-02","04:00"],["America/Los_Angeles",day,"11:00"]]){
    const result=await store.search({...query(clock,date),viewerZone});
    assert.ok(result.candidates.length);
    assert.deepEqual([...new Set(result.candidates.map(c=>c.starts_at_utc))],["2026-12-01T19:00:00Z"]);
  }
});
test("hosted calendar exposes only the signed-in patient's booking and is read-only", async t=>{
  const f=dentalFixture();t.after(f.close);
  const memberStore=await f.store(member);
  const p=await prepare(f,memberStore), {op}=await grant(memberStore,p);
  const booked=(await memberStore.confirm(op)).appointment;
  const key="synthetic-calendar-signing-secret";
  const origin="http://127.0.0.1/api/calendar-preview";
  const expires=String(Date.now()+60000), id=crypto.randomUUID();
  const cookie="loopp="+id+"."+expires+"."+await signature(sessionPayload(id,expires,"loopp"),key);
  const env={POLICY_DB:{withSession:()=>f.binding},SESSION_SIGNING_KEY:key};
  const clock=new Date("2026-11-27T12:00:00-05:00");
  assert.equal((await privateCalendar(new Request(origin),env,clock)).status,401);
  const request=new Request(origin,{headers:{Cookie:cookie}});
  const response=await privateCalendar(request,env,clock);
  assert.equal(response.status,200);
  assert.equal(response.headers.get("Cache-Control"),"private, no-store");
  const calendar=await response.json();
  assert.equal(calendar.canReset,false);
  const ordinary=await (await privateCalendar(request,env,clock,"operator")).json();
  assert.equal(ordinary.canReset,true);
  assert.equal(ordinary.resetRequiresCode,true);
  const operator=await (await privateCalendar(new Request(origin+"?operator",{headers:{Cookie:cookie}}),env,clock,"operator")).json();
  assert.equal(operator.canReset,true);
  assert.equal(operator.resetRequiresCode,true);
  assert.deepEqual(calendar.bookings.map(b=>b.id),[booked.appointment_id]);
  assert.equal(calendar.dailySeats[day]["10:00"].pair_c,"yours");
  assert.equal(calendar.dailySeats[day]["10:30"].pair_c,"yours");
  assert.equal(calendar.dailySeats[day]["11:00"].pair_c,"available");
  const generalCalendar=await (await privateCalendar(request,{...env,DENTAL_DEMO_PATIENT:general},clock)).json();
  assert.deepEqual(generalCalendar.bookings,[]);
  assert.equal(generalCalendar.dailySeats[day]["10:00"].pair_c,"booked");
  assert.equal((await privateCalendar(new Request(origin,{method:"POST",headers:{Cookie:cookie}}),env,clock)).status,405);
  assert.deepEqual(counts(f.db),[6,36,0]);
});
test("uncoded rehearsal reset requires an opted-in isolated fixture on loopback; an operator code takes precedence",()=>{
  const env={DENTAL_LOCAL_REHEARSAL_RESET:"true",DENTAL_PREVIEW_CLOCK:"fixture",DENTAL_ISOLATED_DEMO:"true"};
  const local=new URL("http://127.0.0.1:60283/"), hosted=new URL("https://clinic.example/");
  assert.equal(calendarResetMode(local,env),"rehearsal");
  for(const key of Object.keys(env)) assert.equal(calendarResetMode(local,{...env,[key]:undefined}),"disabled");
  assert.equal(calendarResetMode(hosted,env),"disabled");
  assert.equal(calendarResetMode(new URL("http://127.0.0.1.example/"),env),"disabled");
  for(const url of [local,hosted]) assert.equal(calendarResetMode(url,{...env,DEMO_RESET_CODE:"test"}),"operator");
});
test("demo reset frees only the selected patient's test booking and invalidates stale confirmations", async t=>{
  const f=dentalFixture();t.after(f.close);
  const selected=await f.store(member,"reset-member"), other=await f.store(general,"keep-general");
  const first=await grant(selected,await prepare(f,selected,"14:00","pair_a"));
  const keep=await grant(other,await prepare(f,other,"14:00","pair_b"));
  await selected.confirm(first.op);
  const retained=await other.confirm(keep.op);
  const stale=await grant(selected,await prepare(f,selected,"15:30"));
  await resetDemoPatient(f.binding,member);
  assert.deepEqual(counts(f.db),[6,36,0]);
  assert.deepEqual((await selected.appointments()).appointments,[]);
  assert.equal((await other.appointments()).appointments[0].appointment_id,retained.appointment.appointment_id);
  assert.ok((await selected.search(query("14:00"))).candidates.some(slot=>slot.pair_id==="pair_a"));
  await rejected(selected.confirm(first.op),"CONFIRMATION_STALE");
  await rejected(selected.confirm(stale.op),"CONFIRMATION_STALE");
  await resetDemoPatient(f.binding,member);
  assert.deepEqual(counts(f.db),[6,36,0]);
});
test("recording calendar reset retains another patient's appointment and operation", async t=>{
  const f=dentalFixture();t.after(f.close);
  const mine=await f.store(member,"calendar-reset"), theirs=await f.store(general,"calendar-keep");
  const remove=await grant(mine,await prepare(f,mine,"14:00","pair_a"));
  const keep=await grant(theirs,await prepare(f,theirs,"14:00","pair_b"));
  await mine.confirm(remove.op);
  const retained=await theirs.confirm(keep.op);
  const key="calendar-reset-test", id=crypto.randomUUID(), expires=String(Date.now()+60000);
  const Cookie="loopp="+id+"."+expires+"."+await signature(sessionPayload(id,expires,"loopp"),key);
  const Origin="http://127.0.0.1", request=new Request(Origin+"/api/calendar-preview/reset",{method:"POST",headers:{Origin,Cookie}});
  const env={POLICY_DB:{withSession:()=>f.binding},SESSION_SIGNING_KEY:key,DENTAL_CALENDAR_PREVIEW:"true"};
  const result=await calendarPreview(request,env,new Date("2026-11-30T12:00:00-05:00"),async()=>new Response(null,{headers:{"Set-Cookie":"fixture-session=next"}}),member);
  assert.equal(result.status,200);
  assert.deepEqual((await mine.appointments()).appointments,[]);
  assert.equal((await theirs.appointments()).appointments[0].appointment_id,retained.appointment.appointment_id);
  assert.equal((await theirs.confirm(keep.op)).appointment.appointment_id,retained.appointment.appointment_id);
});
test("isolated demo browsers have separate patients and concurrent rooms can commit only one upcoming cleaning",async t=>{
  const f=dentalFixture();t.after(f.close);
  const url="https://demo.invalid/", secret="synthetic-demo-test";
  const login=async request=>(await demoPatientCookie(request,secret,f.binding)).split(";")[0];
  const withCookie=Cookie=>new Request(url,{headers:{Cookie}});
  const aCookie=await login(new Request(url)), bCookie=await login(new Request(url));
  const a=await demoPatient(withCookie(aCookie),secret), b=await demoPatient(withCookie(bCookie),secret);
  assert.notEqual(a,b);
  assert.equal(await demoPatient(withCookie(await login(withCookie(aCookie))),secret),a);
  assert.equal(await demoPatient(withCookie(aCookie.slice(0,-1)+"!"),secret),undefined);
  const store=patientId=>new DentalStore(f.binding,{patientId,conversationId:crypto.randomUUID(),singleUpcoming:true},()=>new Date("2026-11-30T12:00:00-05:00"));
  const first=store(a), second=store(a), other=store(b);
  await Promise.all([first.initialize(),second.initialize(),other.initialize()]);
  assert.equal((await first.verify()).membership.effective_plan,"care_member");
  const firstOp=await grant(first,await prepare(f,first,"14:00","pair_a"));
  const secondOp=await grant(second,await prepare(f,second,"15:00","pair_b"));
  const outcomes=await Promise.allSettled([first.confirm(firstOp.op),second.confirm(secondOp.op)]);
  assert.equal(outcomes.filter(x=>x.status==="fulfilled").length,1);
  assert.equal(outcomes.find(x=>x.status==="rejected").reason.code,"APPOINTMENT_ALREADY_BOOKED");
  assert.equal((await first.appointments()).appointments.length,1);
  await rejected(second.search(query("10:00")),"APPOINTMENT_ALREADY_BOOKED");
  assert.equal((await other.appointments()).appointments.length,0);
  assert.ok((await other.search(query("10:00"))).candidates.length);
  assert.deepEqual(counts(f.db),[6,36,0]);
});
test("Contract, eligibility and local scheduling windows are checked independently",async t=>{
  const f=dentalFixture(); t.after(f.close);
  for(const patient of ["pat_demo_contract_conflict_01","pat_demo_contract_missing_01"]) {
    const s=await f.store(patient);await rejected(s.verify(),"CONTRACT_STATE_UNRESOLVED");
  }
  const ineligible=await f.store("pat_demo_ineligible_01");
  assert.equal((await ineligible.verify()).eligible_for_routine_cleaning,false);
  await rejected(ineligible.search(query("14:00")),"PATIENT_NOT_ELIGIBLE");
  const expired=await f.store("pat_demo_expired_01");
  const v=await expired.verify();assert.equal(v.membership.resolution,"MEMBERSHIP_EXPIRED_GENERAL_FALLBACK");
  assert.equal(v.booking_window.latest_local_date_inclusive,"2026-12-14");
  assert.equal((await expired.search(query("14:00","2026-12-14"))).candidates.length,3);
  await rejected(expired.search(query("14:00","2026-12-15")),"DATE_OUTSIDE_WINDOW");
  for(const [time,date,count] of [["11:30",day,0],["16:30",day,0],["10:00","2026-12-05",0],["10:00","2026-12-02",2],["14:00","2026-12-03",2]])
    assert.equal((await expired.search(query(time,date))).candidates.length,count);
});
test("The final event must follow the presented proposal and stay current through commit",async t=>{
  const f=dentalFixture(); t.after(f.close); const s=await f.store();
  const e0=await s.finalInput(await s.startInput(),"Yes");
  const p=await prepare(f,s);
  await rejected(s.authorize(e0,p.proposal_id,p.proposal_revision),"CONFIRMATION_STALE");
  const {op}=await grant(s,p);
  assert.equal((await s.pendingOperations())[0].operation_id,op);
  const epoch=await s.startInput();
  await rejected(s.confirm(op),"CONFIRMATION_STALE");
  const amended=await s.finalInput(epoch,"Actually, make it three thirty.");
  await s.invalidate(amended);assert.equal(await s.currentProposal(),null);
  await rejected(s.authorize(amended,p.proposal_id,p.proposal_revision),"CONFIRMATION_STALE");
  const p2=await prepare(f,s,"15:30");
  assert.equal(p2.proposal_id,p.proposal_id);assert.equal(p2.proposal_revision,p.proposal_revision+1);
  const {event,op:op2}=await grant(s,p2);
  await rejected(s.authorize(event,p.proposal_id,p.proposal_revision),"IDEMPOTENCY_CONFLICT");
  const [first,second]=await Promise.all([s.confirm(op2),s.confirm(op2)]);
  assert.equal(first.appointment.appointment_id,second.appointment.appointment_id);
  assert.equal(first.occupancy_row_count,6);assert.deepEqual(counts(f.db),[6,36,0]);
  assert.equal((await s.status(op2)).status,"succeeded");
  assert.equal((await s.appointments()).appointments[0].starts_at_local,p2.starts_at_local);
  await s.startInput();assert.equal((await s.confirm(op2)).idempotency_replay,true);
});
test("Competing patients for one pair cannot partially commit; a later adjacent appointment can",async t=>{
  const f=dentalFixture(); t.after(f.close);const a=await f.store(member), b=await f.store(general);
  const ap=await prepare(f,a),bp=await prepare(f,b);
  const {op:ao}=await grant(a,ap),{op:bo}=await grant(b,bp);
  const results=await Promise.allSettled([a.confirm(ao),b.confirm(bo)]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(results.find(r=>r.status==="rejected").reason.code,"SLOT_UNAVAILABLE");
  assert.deepEqual(counts(f.db),[6,36,0]);await rejected(a.status(bo),"FORBIDDEN_OR_NOT_FOUND");
  const loser=results[0].status==="rejected"?a:b;
  const lost=await loser.status(loser===a?ao:bo);
  assert.equal(lost.unavailable_start,bp.starts_at_local);
  assert.equal(lost.appointment_id,null);
  const next=await prepare(f,loser,"11:00","pair_c");await loser.confirm((await grant(loser,next)).op);
  assert.deepEqual(counts(f.db),[7,42,0]);
});
test("The patient occupancy key also protects competing conversations booking distinct chairs",async t=>{
  const f=dentalFixture();t.after(f.close);const a=await f.store(member,"one"),b=await f.store(member,"two");
  const ap=await prepare(f,a,"14:00","pair_a"),bp=await prepare(f,b,"14:00","pair_b");
  const {op:ao}=await grant(a,ap),{op:bo}=await grant(b,bp);
  const outcomes=await Promise.allSettled([a.confirm(ao),b.confirm(bo)]);
  assert.equal(outcomes.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(outcomes.find(r=>r.status==="rejected").reason.code,"PATIENT_OVERLAP");
  assert.deepEqual(counts(f.db),[6,36,0]);
});
test("Membership expiry and changed rules invalidate a prepared booking",async t=>{
  const f=dentalFixture();t.after(f.close);let now="2026-11-30T09:00:00-05:00";
  const a=await f.store("pat_demo_expiring_01","expiry",()=>new Date(now));
  const p=await prepare(f,a),{op}=await grant(a,p); now="2026-11-30T09:05:00-05:00";
  await rejected(a.confirm(op),"ACCOUNT_CHANGED");assert.equal((await a.verify()).membership.effective_plan,"general");
  const b=await f.store();const pb=await prepare(f,b),{op:ob}=await grant(b,pb);
  const rules=await b.activeRules();rules.rules_version="1.1.0";rules.contract_compatibility.active_rules_version="1.1.0";
  f.db.prepare("UPDATE dental_rules SET config=?").run(JSON.stringify(rules));
  await rejected(b.confirm(ob),"RULES_CHANGED");assert.deepEqual(counts(f.db),[5,30,0]);
});
test("Unknown delivery of a D1 batch is reconciled with its original durable operation",async t=>{
  const f=dentalFixture(); t.after(f.close);const s=await f.store(member,"recover");
  const p=await prepare(f,s),{op}=await grant(s,p);
  const batch=f.binding.batch.bind(f.binding);
  let fault=true;
  f.binding.batch=async statements=>{
    const result=await batch(statements);
    if(fault){fault=false;throw new Error("Simulated lost response after SQLite commit");}return result;
  };
  assert.equal((await s.confirm(op)).appointment.status,"confirmed");
  const reconnected=await f.store(member,"recover");
  assert.equal((await reconnected.status(op)).status,"succeeded");
  assert.equal((await reconnected.confirm(op)).idempotency_replay,true);
  assert.deepEqual(counts(f.db),[6,36,0]);
});
const commitFaultPoints = {
  "LFT-FLOW-056 appointment insert": "AFTER INSERT ON dental_appointments",
  "LFT-FLOW-057 middle occupancy insert": "AFTER INSERT ON dental_occupancy WHEN (SELECT count(*) FROM dental_occupancy WHERE appointment=NEW.appointment)=3",
  "LFT-FLOW-058 operation success update": "BEFORE UPDATE OF status ON dental_operations WHEN NEW.status='succeeded'"
};
for (const [label, trigger] of Object.entries(commitFaultPoints)) {
  test(label + " records a definitive rollback", async t => {
    const f = dentalFixture();
    t.after(f.close);
    const store = await f.store(member, "rollback");
    const {op} = await grant(store, await prepare(f, store, "14:00", "pair_a"));
    f.db.exec("CREATE TEMP TRIGGER commit_fault " + trigger + " BEGIN SELECT RAISE(ABORT,'statement aborted'); END");
    await rejected(store.confirm(op), "BOOKING_WRITE_FAILED");
    const reopened = await f.store(member, "rollback");
    const status = await reopened.status(op);
    assert.equal(status.status, "failed");
    assert.equal(status.next_action, "report_failure");
    assert.equal(status.appointment_id, null);
    assert.deepEqual(await reopened.pendingOperations(), []);
    f.db.exec("DROP TRIGGER commit_fault");
    await rejected(reopened.confirm(op), "BOOKING_WRITE_FAILED");
    assert.deepEqual(counts(f.db), [5,30,0]);
  });
}

test("Missing commit acknowledgement and unavailable readback preserve an unknown outcome", async t => {
  const f = dentalFixture();
  t.after(f.close);
  const store = await f.store(member, "disconnect");
  const {op} = await grant(store, await prepare(f, store, "14:00", "pair_a"));
  const originalBatch = f.binding.batch;
  const originalPrepare = f.binding.prepare;
  let offline = false;
  f.binding.batch = async statements => {
    await originalBatch(statements);
    offline = true;
    throw new Error("Connection reset before receipt");
  };
  f.binding.prepare = sql => {
    if (offline) throw new Error("Connection unavailable during lookup");
    return originalPrepare(sql);
  };
  await assert.rejects(store.confirm(op), error => error.code === "OUTCOME_UNKNOWN" && error.details.operation_id === op);
  f.binding.batch = originalBatch;
  f.binding.prepare = originalPrepare;
  const reopened = await f.store(member, "disconnect");
  const receipt = await reopened.status(op);
  assert.equal(receipt.status, "succeeded");
  assert.equal((await reopened.confirm(op)).appointment.appointment_id, receipt.appointment_id);
  assert.deepEqual(counts(f.db), [6,36,0]);
});

test("Unrecorded failure status keeps the original handle available for reconciliation", async t => {
  const f = dentalFixture();
  t.after(f.close);
  const store = await f.store(member, "failed-status");
  const {op} = await grant(store, await prepare(f, store, "14:00", "pair_a"));
  f.db.exec("CREATE TEMP TRIGGER reject_booking AFTER INSERT ON dental_appointments BEGIN SELECT RAISE(ABORT,'statement aborted'); END");
  f.db.exec("CREATE TEMP TRIGGER reject_marker BEFORE UPDATE OF status ON dental_operations WHEN NEW.status='failed' BEGIN SELECT RAISE(ABORT,'marker unavailable'); END");
  await assert.rejects(store.confirm(op), error => error.code === "OUTCOME_UNKNOWN" && error.details.operation_id === op);
  assert.equal((await store.status(op)).status, "in_progress");
  assert.deepEqual(counts(f.db), [5,30,0]);
});

test("Unresolved contract can create one persisted, scoped mock ticket without creating an appointment",async t=>{
  const f=dentalFixture();t.after(f.close);const a=await f.store("pat_demo_contract_missing_01"),b=await f.store();
  const event=await a.finalInput(await a.startInput(),"Please ask the clinic.");
  const first=await a.escalate("CONTRACT_STATE_UNRESOLVED",event);
  assert.deepEqual(await a.escalate("CONTRACT_STATE_UNRESOLVED",event),first);
  await rejected(b.escalate("CONTRACT_STATE_UNRESOLVED",event),"FORBIDDEN_OR_NOT_FOUND");
  assert.deepEqual(counts(f.db),[5,30,1]);assert.equal(first.human_has_responded,false);
});


test("Signed session expiry is enforced inside the booking transaction",async t=>{
  const f=dentalFixture();t.after(f.close);
  const expiresAt=Date.now()+60000;
  const s=new DentalStore(f.binding,{conversationId:"session-expiry",patientId:member,expiresAt},()=>new Date("2026-11-30T17:00:00Z"));
  await s.initialize();
  const p=await prepare(f,s),{op}=await grant(s,p);
  f.db.function("unixepoch",{varargs:true},()=>expiresAt/1000);
  await rejected(s.confirm(op),"AUTH_REQUIRED");
  assert.deepEqual(counts(f.db),[5,30,0]);
});
test("Repeated and concurrent follow-ups reuse one persisted review ticket for the original operation",async t=>{
  const f=dentalFixture();t.after(f.close);
  const s=await f.store(member,"repeated-lookup");
  const p=await prepare(f,s);
  const {op,event}=await grant(s,p);
  const followUp=await s.finalInput(await s.startInput(),"Has my appointment been confirmed?");
  const reconnected=await f.store(member,"repeated-lookup");
  const reason="OPERATION_OUTCOME_UNKNOWN";
  const [first,second]=await Promise.all([s.escalate(reason,event,op),reconnected.escalate(reason,followUp,op)]);
  assert.equal(first.ticket_id,second.ticket_id);
  assert.equal(first.related_operation_id,op);
  const retry=await s.finalInput(await s.startInput(),"Please check again.");
  assert.deepEqual(await s.escalate(reason,retry,op),first);
  assert.deepEqual(counts(f.db),[5,30,1]);
  await rejected(s.escalate(reason,retry),"INVALID_ARGUMENT");
});
