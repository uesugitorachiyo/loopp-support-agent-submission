import { cells, defaults, iso, people, schedule, type Slot } from "./domain.ts";

export const clinic = defaults.clinic.clinic_id;
const tables = [
  "CREATE TABLE IF NOT EXISTS dental_rules (clinic_id TEXT PRIMARY KEY, config TEXT NOT NULL, blocks TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS dental_accounts (clinic_id TEXT NOT NULL, patient_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(clinic_id,patient_id))",
  "CREATE TABLE IF NOT EXISTS dental_conversations (id TEXT PRIMARY KEY, patient TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0, speaking INTEGER NOT NULL DEFAULT 0, event TEXT, proposal TEXT, revision INTEGER NOT NULL DEFAULT 0, presented INTEGER NOT NULL DEFAULT 0, phase TEXT NOT NULL DEFAULT 'empty')",
  "CREATE TABLE IF NOT EXISTS dental_events (id TEXT PRIMARY KEY, conversation TEXT NOT NULL, epoch INTEGER NOT NULL, text TEXT NOT NULL, proposal TEXT, revision INTEGER NOT NULL, UNIQUE(conversation,epoch))",
  "CREATE TABLE IF NOT EXISTS dental_candidates (id TEXT PRIMARY KEY, conversation TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS dental_evidence (id TEXT PRIMARY KEY, conversation TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS dental_proposals (id TEXT NOT NULL, revision INTEGER NOT NULL, conversation TEXT NOT NULL, data TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(id,revision))",
  "CREATE TABLE IF NOT EXISTS dental_operations (id TEXT PRIMARY KEY, conversation TEXT NOT NULL, patient TEXT NOT NULL, event TEXT NOT NULL UNIQUE, epoch INTEGER NOT NULL, proposal TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, error TEXT)",
  "CREATE INDEX IF NOT EXISTS dental_pending_by_conversation ON dental_operations(conversation,status)",
  "CREATE TABLE IF NOT EXISTS dental_appointments (id TEXT PRIMARY KEY, clinic_id TEXT NOT NULL, patient TEXT NOT NULL, operation TEXT NOT NULL UNIQUE, data TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS dental_patient_appointments ON dental_appointments(clinic_id,patient)",
  "CREATE TABLE IF NOT EXISTS dental_occupancy (clinic_id TEXT NOT NULL, resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, cell TEXT NOT NULL, appointment TEXT NOT NULL REFERENCES dental_appointments(id), PRIMARY KEY(clinic_id,resource_type,resource_id,cell))",
  "CREATE TABLE IF NOT EXISTS dental_tickets (id TEXT PRIMARY KEY, conversation TEXT NOT NULL, event TEXT NOT NULL, reason TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(conversation,event,reason))",
  "CREATE TABLE IF NOT EXISTS dental_session_guard (ok INTEGER NOT NULL CONSTRAINT dental_session_valid CHECK(ok=1))",
  "CREATE TABLE IF NOT EXISTS dental_policy_guard (ok INTEGER NOT NULL CONSTRAINT dental_source_current CHECK(ok=1))",
  "CREATE TABLE IF NOT EXISTS dental_commit_guard (ok INTEGER NOT NULL CONSTRAINT dental_guard CHECK(ok=1))",
  "CREATE TABLE IF NOT EXISTS dental_single_booking_guard (ok INTEGER NOT NULL CONSTRAINT dental_single_booking CHECK(ok=1))"
];
export type DentalDB = Pick<D1Database,"prepare"|"batch">;
export function appointmentStatements(db: DentalDB, slot: Slot & {rules_id?:string;rules_version?:string;policy_evidence_id?:string;proposal_id?:string;proposal_revision?:number;effective_plan?:string}, patient: string, op: string, id: string, tz: string, cellMinutes: number) {
  const data={...slot,appointment_id:id,patient_id:patient,clinic_id:clinic,timezone:tz,status:"confirmed"};
  const rows=cells(slot,patient,cellMinutes);
  return [
    db.prepare("INSERT INTO dental_appointments VALUES (?,?,?,?,?)").bind(id,clinic,patient,op,JSON.stringify(data)),
    db.prepare("INSERT INTO dental_occupancy VALUES "+rows.map(()=>"(?,?,?,?,?)").join(",")).bind(...rows.flatMap(([kind,resource,cell])=>[clinic,kind,resource,cell,id]))
  ];
}
export async function ensureSchema(db: DentalDB) {
  // Install all synthetic records once, with their occupancy claims in the same transaction.
  // A simultaneous first session may win the insert; verify its committed marker before returning.
  try {
    if(await db.prepare("SELECT 1 AS ready FROM dental_rules WHERE clinic_id=? AND NOT EXISTS(SELECT 1 FROM dental_session_guard WHERE ok<>1) AND NOT EXISTS(SELECT 1 FROM dental_single_booking_guard WHERE ok<>1)").bind(clinic).first()) return;
  } catch(error) { if(!/no such table: dental_(rules|session_guard|single_booking_guard)/.test(String(error))) throw error; }
  await db.batch(tables.map(sql=>db.prepare(sql)));
  if (await db.prepare("SELECT 1 AS ready FROM dental_rules WHERE clinic_id=?").bind(clinic).first()) return;
  const statements=[db.prepare("INSERT INTO dental_rules VALUES (?,?,?)").bind(clinic,JSON.stringify(defaults),JSON.stringify(schedule.resource_blocks))];
  for (const patient of people.patients) {
    const membership=people.memberships.find(m=>m.patient_id===patient.patient_id);
    const contract=people.contracts.find(c=>c.contract_id===membership?.contract_id);
    statements.push(db.prepare("INSERT INTO dental_accounts VALUES (?,?,?)").bind(clinic,patient.patient_id,JSON.stringify({patient,membership,contract})));
  }
  for (const a of schedule.confirmed_appointments) {
    const slot={service_id:a.service_id,pair_id:a.pair_id,chair_id:a.chair_id,hygienist_id:a.hygienist_id,starts_at_local:a.starts_at,ends_at_local:a.ends_at,
      starts_at_utc:iso(new Date(a.starts_at)),ends_at_utc:iso(new Date(a.ends_at))};
    statements.push(...appointmentStatements(db,slot,a.patient_id,a.operation_id,a.appointment_id,a.timezone,defaults.commit.occupancy_cell_minutes));
  }
  try {await db.batch(statements);}
  catch (error) {
    if (!await db.prepare("SELECT 1 AS ready FROM dental_rules WHERE clinic_id=?").bind(clinic).first()) throw error;
  }
}

