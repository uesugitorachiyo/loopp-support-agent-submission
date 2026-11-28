import assert from "node:assert/strict";
import test from "node:test";
import manifest from "../fixtures/dental/policy_manifest.json" with { type: "json" };
import { defaults, people, schedule, slots, verifyAccount } from "../src/dental/domain.ts";
import { dentalFixture, bookingEvidence } from "./helpers/dental.mjs";

const atFixtureTime = new Date(defaults.clock.fixture_now);

function accountFor(id) {
  const patient = people.patients.find(item => item.patient_id === id);
  const membership = people.memberships.find(item => item.patient_id === id);
  const contract = people.contracts.find(item => item.contract_id === membership.contract_id);
  return structuredClone({ patient, membership, contract });
}

function atTen(account, rules, date) {
  const actor = verifyAccount(account, rules, atFixtureTime);
  const query = {
    service_id: "routine_cleaning",
    date_from: date, date_to: date,
    time_preferences: { not_before: "10:00", not_after: "10:00" },
    limit: 3
  };
  return [...slots(query, actor, rules, schedule.resource_blocks)];
}

test("DENTAL-09 the expanded search requires explicit contract compatibility", async t => {
  const fixture = dentalFixture();
  t.after(() => fixture.close());
  const account = accountFor("pat_demo_general_01");
  const store = await fixture.store(account.patient.patient_id);
  const overlay = manifest.isolated_test_overlays.find(item => item.overlay_id === "overlay_general_horizon_21_days");
  const date = overlay.probe_local_date;
  const query = { service_id: "routine_cleaning", date_from: date, date_to: date, limit: 3,
    time_preferences: { not_before: "10:00", not_after: "10:00" } };
  await assert.rejects(store.search(query), { code: "DATE_OUTSIDE_WINDOW" });
  assert.deepEqual((await store.appointments()).appointments, []);

  const changed = structuredClone(defaults);
  changed.rules_version = overlay.rules_version;
  changed.plans.general.horizon_local_calendar_days = 21;
  const update = fixture.db.prepare("UPDATE dental_rules SET config=? WHERE clinic_id=?");
  update.run(JSON.stringify(changed), defaults.clinic.clinic_id);
  await assert.rejects(store.search(query), { code: "CONTRACT_STATE_UNRESOLVED" });
  changed.contract_compatibility = structuredClone(overlay.contract_compatibility_overlay);
  update.run(JSON.stringify(changed), defaults.clinic.clinic_id);
  const verified = await store.verify();
  assert.equal(verified.booking_window.latest_local_date_inclusive, "2026-12-21");
  assert.equal(verified.contract.rules_version, "1.0.0");
  const options = (await store.search(query)).candidates;
  assert.deepEqual(options.map(slot => slot.pair_id), ["pair_a", "pair_b", "pair_c"]);

});

test("DENTAL-10 a fresh active patient commits once while the expired account stays in its general window", async t => {
  const fresh = "pat_demo_eval_fresh_01";
  function freshAccount(source) {
    const account = accountFor(source);
    for (const row of [account.patient, account.membership, account.contract]) row.patient_id = fresh;
    account.patient.membership_id = account.membership.membership_id = "eval-membership-fresh";
    account.membership.contract_id = account.contract.contract_id = "eval-contract-fresh";
    return account;
  }
  const query = { service_id: "routine_cleaning", date_from: "2026-12-18", date_to: "2026-12-18", limit: 3,
    time_preferences: { not_before: "10:00", not_after: "10:00" } };
  for (const source of ["pat_demo_member_01", "pat_demo_expired_01"]) {
    const fixture = dentalFixture();
    t.after(fixture.close);
    await fixture.store();
    const account = freshAccount(source);
    fixture.db.prepare("INSERT INTO dental_accounts VALUES (?,?,?)")
      .run(defaults.clinic.clinic_id, fresh, JSON.stringify(account));
    const store = await fixture.store(fresh);
    const active = source === "pat_demo_member_01";
    assert.equal((await store.verify()).membership.effective_plan, active ? "care_member" : "general");
    if (!active) {
      await assert.rejects(store.search(query), { code: "DATE_OUTSIDE_WINDOW" });
      const ordinary = await store.search({ ...query, date_from: "2026-12-01", date_to: "2026-12-01" });
      assert.equal(ordinary.candidates.length, 1);
      assert.deepEqual((await store.appointments()).appointments, []);
      continue;
    }
    const options = (await store.search(query)).candidates;
    const evidence = await bookingEvidence(fixture, store);
    const proposal = await store.prepare(options[0].candidate_id, evidence.evidence_id);
    await store.markPresented(proposal.proposal_id, proposal.proposal_revision);
    assert.deepEqual((await store.appointments()).appointments, []);
    const event = await store.finalInput(await store.startInput(), "Yes, book December eighteenth at ten.");
    const operation = await store.authorize(event, proposal.proposal_id, proposal.proposal_revision);
    const result = await store.confirm(operation);
    assert.equal(result.occupancy_row_count, 6);
    const saved = (await store.appointments()).appointments;
    assert.equal(saved.length, 1);
    assert.equal(saved[0].appointment_id, (await store.status(operation)).appointment_id);
    assert.equal(saved[0].patient_id, fresh);
    assert.equal(saved[0].starts_at_local, "2026-12-18T10:00:00-08:00");
    assert.equal(saved[0].ends_at_local, "2026-12-18T11:00:00-08:00");
  }
});

test("DENTAL-19 rejects a configured whole-clinic closure while an adjacent weekday stays open", () => {
  const rules = structuredClone(defaults);
  const member = accountFor("pat_demo_member_01");
  const date = "2026-12-08";
  assert.equal(atTen(member, rules, date).length, 3);
  rules.calendar.configured_closures.push(date);
  assert.deepEqual(atTen(member, rules, date), []);
  const next = atTen(member, rules, "2026-12-09");
  assert.deepEqual(next.map(slot => slot.pair_id), ["pair_a", "pair_b", "pair_c"]);
  for (const slot of next) {
    assert.equal(Date.parse(slot.ends_at_utc) - Date.parse(slot.starts_at_utc), 60 * 60 * 1000);
  }
});

