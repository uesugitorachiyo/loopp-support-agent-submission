import { addDays, cells, DentalError, eligible, iso, requireDental as check, slots, validDate, verifyAccount,
  type Account, type Blocks, type Rules, type Search, type Slot } from "./domain.ts";
import { appointmentStatements, clinic, ensureSchema, type DentalDB } from "./store-schema.ts";
import { currentEvidenceGuards, type BookingEvidence } from "./store-policy.ts";
export { DentalError };
type Scope = { conversationId: string; patientId: string; expiresAt?: number; singleUpcoming?: boolean };
type State = { id:string; patient:string; epoch:number; speaking:number; event:string|null; proposal:string|null; revision:number; presented:number; phase:string };

type Candidate = Slot & { candidate_id:string; rules_id:string; rules_version:string; effective_plan:string };
type Proposal = Candidate & { proposal_id:string; proposal_revision:number; patient_id:string; clinic_id:string; timezone:string; policy_evidence_id:string;
  creates_hold:false; requires_final_user_confirmation:true; status:"awaiting_confirmation" };
type Operation = { id:string; conversation:string; patient:string; event:string; epoch:number; proposal:string; revision:number; digest:string; status:string; error:string|null };
type Appointment = Slot & { appointment_id:string; patient_id:string; clinic_id:string; timezone:string; status:string };
const id=(kind:string)=>kind+"_"+crypto.randomUUID();
const upcomingBooking="FROM dental_appointments WHERE clinic_id=? AND patient=? AND julianday(json_extract(data,'$.ends_at_utc'))>julianday(?)";
const ticketReasons=new Set(["CONTRACT_STATE_UNRESOLVED","POLICY_EVIDENCE_INSUFFICIENT","ACCOUNT_DATA_UNAVAILABLE","SERVICE_ELIGIBILITY_UNCONFIRMED","OUT_OF_SCOPE_REQUEST","OPERATION_OUTCOME_UNKNOWN","REPEATED_TOOL_FAILURE"]);
const digest=async (s:string)=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s))), x=>x.toString(16).padStart(2,"0")).join("");
function isSqliteConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Node SQLite exposes the extended result code. Its low byte is SQLITE_CONSTRAINT (19).
  if ("code" in error && error.code === "ERR_SQLITE_ERROR" && "errcode" in error
      && typeof error.errcode === "number" && Number.isInteger(error.errcode)) {
    return (error.errcode & 0xff) === 19;
  }
  // D1 serializes the SQLite result at the end of its statement error.
  return error.message.startsWith("D1_ERROR: ") &&
    /: SQLITE_CONSTRAINT(?: \(extended: SQLITE_CONSTRAINT_[A-Z_]+\))?$/.test(error.message);
}
function restrictedFields(slot: Slot): Slot {
  const {service_id,pair_id,hygienist_id,chair_id,starts_at_local,ends_at_local,starts_at_utc,ends_at_utc}=slot;
  return {service_id,pair_id,hygienist_id,chair_id,starts_at_local,ends_at_local,starts_at_utc,ends_at_utc};
}
export class DentalStore {
  private db: DentalDB;
  private scope: Scope;
  private now: ()=>Date;
  private ready=false;
  constructor(db:D1Database, scope:Scope, now:()=>Date=()=>new Date()) {
    this.db=db.withSession?.("first-primary") ?? db;
    this.scope={...scope}; this.now=now;
  }
  private requireSession() {
    check(this.ready && (this.scope.expiresAt===undefined || Date.now()<this.scope.expiresAt),"AUTH_REQUIRED");
  }
  private get room(){this.requireSession();return this.scope.conversationId;}
  private get patient(){this.requireSession();return this.scope.patientId;}
  private sql(query:string,...args:(string|number|null)[]){return this.db.prepare(query).bind(...args);}
  async initialize() {
    if(this.ready) {this.requireSession();return;}
    check(this.scope.expiresAt===undefined || Number.isSafeInteger(this.scope.expiresAt) && Date.now()<this.scope.expiresAt,"AUTH_REQUIRED");
    const {conversationId,patientId}=this.scope;
    check(conversationId && patientId && conversationId.length<=200 && patientId.length<=200,"AUTH_REQUIRED");
    await ensureSchema(this.db);
    check(await this.sql("SELECT 1 FROM dental_accounts WHERE clinic_id=? AND patient_id=?",clinic,patientId).first(),"FORBIDDEN_OR_NOT_FOUND");
    await this.sql("INSERT INTO dental_conversations(id,patient) VALUES(?,?) ON CONFLICT(id) DO NOTHING",conversationId,patientId).run();
    const owner=await this.sql("SELECT patient FROM dental_conversations WHERE id=?",conversationId).first<{patient:string}>();
    check(owner?.patient===patientId,"FORBIDDEN_OR_NOT_FOUND"); this.ready=true;
  }
  private async state() {
    const row=await this.sql("SELECT * FROM dental_conversations WHERE id=? AND patient=?",this.room,this.patient).first<State>();
    check(row,"AUTH_REQUIRED");return row;
  }
  private async context() {
    const row=await this.sql("SELECT r.config,r.blocks,a.data FROM dental_rules r JOIN dental_accounts a USING(clinic_id) WHERE r.clinic_id=? AND a.patient_id=?",clinic,this.patient)
      .first<{config:string;blocks:string;data:string}>();
    check(row,"ACCOUNT_DATA_UNAVAILABLE");
    const rules:Rules=JSON.parse(row.config), blocks:Blocks=JSON.parse(row.blocks), account:Account=JSON.parse(row.data);
    check(account.patient.patient_id===this.patient && rules.clinic.clinic_id===clinic,"ACCOUNT_DATA_UNAVAILABLE");
    const verified=verifyAccount(account,rules,this.now());
    return {row,rules,blocks,verified};
  }
  async activeRules() { return (await this.context()).rules; }
  async verify() {
    const {verified}=await this.context();
    return {...verified,verified_context_ref:id("context")};
  }
  private async occupancy(from:string,to:string) {
    const result=await this.sql("SELECT resource_type,resource_id,cell FROM dental_occupancy WHERE clinic_id=? AND cell>=? AND cell<?",clinic,
      addDays(from,-1)+"T00:00:00Z",addDays(to,2)+"T00:00:00Z").all<{resource_type:string;resource_id:string;cell:string}>();
    return new Set(result.results.map(r=>JSON.stringify([r.resource_type,r.resource_id,r.cell])));
  }
  async search(query:Search) {
    check(!await this.currentDemoBooking(),"APPOINTMENT_ALREADY_BOOKED");
    const {rules,blocks,verified}=await this.context();
    const options=slots(query,verified,rules,blocks);
    let next=options.next(); // Validates the requested range before any occupancy query.
    const occupied=await this.occupancy(query.viewerZone ? addDays(query.date_from,-2) : query.date_from,query.viewerZone ? addDays(query.date_to,2) : query.date_to);
    const candidates:Candidate[]=[];
    while(!next.done && candidates.length<query.limit) {
      const slot=next.value;
      if(cells(slot,this.patient,rules.commit.occupancy_cell_minutes).every(c=>!occupied.has(JSON.stringify(c)))) {
        candidates.push({...slot,candidate_id:id("candidate"),effective_plan:verified.membership.effective_plan,rules_id:rules.rules_id,rules_version:rules.rules_version});
      }
      next=options.next();
    }
    if(candidates.length) await this.db.batch(candidates.map(c=>this.sql("INSERT INTO dental_candidates VALUES(?,?,?)",c.candidate_id,this.room,JSON.stringify(c))));
    return {result_kind:candidates.length?"AVAILABLE":"NO_AVAILABILITY",timezone:rules.clinic.timezone,snapshot_id:id("snapshot"),observed_at:iso(this.now()),is_hold:false,
      candidates,effective_plan:verified.membership.effective_plan,rules_id:rules.rules_id,rules_version:rules.rules_version};
  }
  async saveEvidence<T extends BookingEvidence>(e:T) {
    const {verified,rules}=await this.context();
    check(e.evidence_id && e.effective_plan===verified.membership.effective_plan && e.rules_version===rules.rules_version && e.rules_id===rules.rules_id,"POLICY_VERSION_MISMATCH");
    if(e.usable_for_booking) await currentEvidenceGuards(this.db,e,rules,addDays(verified.booking_window.earliest_local_date,-rules.calendar.earliest_booking_local_day_offset));
    await this.sql("INSERT INTO dental_evidence VALUES (?,?,?)",e.evidence_id,this.room,JSON.stringify(e)).run();
    return e;
  }
  private async recheck(c:Candidate,evidenceId:string) {
    const ctx=await this.context();
    const {rules,verified,blocks}=ctx;
    eligible(verified);
    check(c.rules_id===rules.rules_id && c.rules_version===rules.rules_version,"RULES_CHANGED");
    check(c.effective_plan===verified.membership.effective_plan,"ACCOUNT_CHANGED",verified.booking_window);
    const row=await this.sql("SELECT data FROM dental_evidence WHERE id=? AND conversation=?",evidenceId,this.room).first<{data:string}>();
    check(row,"POLICY_EVIDENCE_INSUFFICIENT");
    const e:BookingEvidence=JSON.parse(row.data);
    check(e.usable_for_booking && e.effective_plan===c.effective_plan && e.rules_version===c.rules_version && e.rules_id===c.rules_id,"POLICY_EVIDENCE_INSUFFICIENT");
    const date=c.starts_at_local.slice(0,10), time=c.starts_at_local.slice(11,16);
    const options=slots({service_id:c.service_id,date_from:date,date_to:date,time_preferences:{not_before:time,not_after:time},limit:1},verified,rules,blocks);
    check([...options].some(s=>JSON.stringify(restrictedFields(s))===JSON.stringify(restrictedFields(c))),"SLOT_UNAVAILABLE");
    const occupied=await this.occupancy(date,date);
    for (const cell of cells(c,this.patient,rules.commit.occupancy_cell_minutes))
      check(!occupied.has(JSON.stringify(cell)),cell[0]==="patient"?"PATIENT_OVERLAP":"SLOT_UNAVAILABLE");
    const policyGuards=await currentEvidenceGuards(this.db,e,rules,addDays(verified.booking_window.earliest_local_date,-rules.calendar.earliest_booking_local_day_offset));
    return {...ctx,evidenceRow:row.data,policyGuards};
  }
  private async storedProposal(proposal:string,revision:number) {
    const row=await this.sql("SELECT data,digest FROM dental_proposals WHERE id=? AND revision=? AND conversation=?",proposal,revision,this.room).first<{data:string;digest:string}>();
    check(row,"FORBIDDEN_OR_NOT_FOUND");return {proposal:JSON.parse(row.data) as Proposal,digest:row.digest};
  }
  async currentProposal() {
    const s=await this.state();
    if(s.phase!=="awaiting" || !s.proposal) return null;
    const {proposal}=await this.storedProposal(s.proposal,s.revision);
    return {...proposal,presented:!!s.presented};
  }
  private guard(query:string,...args:(string|number|null)[]) {
    return this.sql("INSERT INTO dental_commit_guard(ok) SELECT CASE WHEN EXISTS("+query+") THEN 1 ELSE 0 END",...args);
  }
  private async guarded(statements:D1PreparedStatement[],code:string) {
    const sessionGuards=this.scope.expiresAt===undefined?[]:[
      this.sql("INSERT INTO dental_session_guard SELECT CASE WHEN unixepoch('now','subsec')*1000 < ? THEN 1 ELSE 0 END",this.scope.expiresAt),
      this.sql("DELETE FROM dental_session_guard")
    ];
    try {await this.db.batch([...sessionGuards,...statements,this.sql("DELETE FROM dental_commit_guard"),this.sql("DELETE FROM dental_policy_guard"),...this.scope.singleUpcoming?[this.sql("DELETE FROM dental_single_booking_guard")]:[]]);}
    catch(error){if(String(error).includes("dental_session_valid")) throw new DentalError("AUTH_REQUIRED");if(String(error).includes("dental_source_current")) throw new DentalError("POLICY_VERSION_MISMATCH");if(String(error).includes("dental_single_booking")) throw new DentalError("APPOINTMENT_ALREADY_BOOKED");if(String(error).includes("dental_guard")) throw new DentalError(code);throw error;}
  }
  async prepare(candidateId:string,evidenceId:string,expectedEvent?:string) {
    const s=await this.state();
    if(expectedEvent!==undefined) check(s.event===expectedEvent && !s.speaking,"CONFIRMATION_STALE");
    const row=await this.sql("SELECT data FROM dental_candidates WHERE id=? AND conversation=?",candidateId,this.room).first<{data:string}>();
    check(row,"FORBIDDEN_OR_NOT_FOUND");
    const c:Candidate=JSON.parse(row.data);
    const {rules}=await this.recheck(c,evidenceId);
    if(s.phase==="awaiting" && s.proposal) {
      const {proposal:p}=await this.storedProposal(s.proposal,s.revision);
      if(p.candidate_id===candidateId && p.policy_evidence_id===evidenceId) return p;
    }
    const proposalId=s.phase==="confirmed" || !s.proposal ? id("proposal") : s.proposal;
    const revision=proposalId===s.proposal?s.revision+1:1;
    const p:Proposal={...c,proposal_id:proposalId,proposal_revision:revision,clinic_id:clinic,patient_id:this.patient,timezone:rules.clinic.timezone,
      policy_evidence_id:evidenceId,creates_hold:false,requires_final_user_confirmation:true,status:"awaiting_confirmation"};
    const data=JSON.stringify(p), hash=await digest(data);
    await this.guarded([
      this.guard("SELECT 1 FROM dental_conversations WHERE id=? AND patient=? AND epoch=? AND speaking=0 AND revision=? AND phase=? AND proposal IS ?",
        this.room,this.patient,s.epoch,s.revision,s.phase,s.proposal),
      this.sql("INSERT INTO dental_proposals VALUES(?,?,?,?,?)",proposalId,revision,this.room,data,hash),
      this.sql("UPDATE dental_conversations SET proposal=?,revision=?,phase='awaiting',presented=0 WHERE id=?",proposalId,revision,this.room)
    ],"PROPOSAL_STALE");return p;
  }
  async markPresented(proposalId:string,revision:number,expectedEvent?:string) {
    await this.guarded([this.guard("SELECT 1 FROM dental_conversations WHERE id=? AND proposal=? AND revision=? AND phase='awaiting' AND speaking=0 AND (? IS NULL OR event=?)",this.room,proposalId,revision,expectedEvent??null,expectedEvent??null),
      this.sql("UPDATE dental_conversations SET presented=1 WHERE id=?",this.room)],"PROPOSAL_STALE");
  }
  async startInput() {
    const results=await this.db.batch<{epoch:number}>([
      this.sql("UPDATE dental_conversations SET epoch=epoch+1,speaking=1,event=NULL WHERE id=? AND patient=? RETURNING epoch",this.room,this.patient),
      this.sql("UPDATE dental_operations SET status='failed',error='CONFIRMATION_STALE' WHERE conversation=? AND status='in_progress'",this.room)
    ]);
    const epoch=Number(results[0].results[0]?.epoch);check(epoch>0,"AUTH_REQUIRED");return epoch;
  }
  async finalInput(epoch:number,text:string) {
    check(text.trim().length>0 && text.length<=16000,"INVALID_ARGUMENT");
    const event=id("event");
    await this.guarded([
      this.guard("SELECT 1 FROM dental_conversations WHERE id=? AND epoch=? AND speaking=1",this.room,epoch),
      this.sql("INSERT INTO dental_events SELECT ?,id,epoch,?,CASE WHEN phase='awaiting' AND presented=1 THEN proposal END,revision FROM dental_conversations WHERE id=?",event,text,this.room),
      this.sql("UPDATE dental_conversations SET speaking=0,event=? WHERE id=?",event,this.room)
    ],"CONFIRMATION_STALE");return event;
  }
  async invalidate(event:string) {
    await this.guarded([this.guard("SELECT 1 FROM dental_conversations WHERE id=? AND event=? AND speaking=0",this.room,event),
      this.sql("UPDATE dental_conversations SET phase='invalidated',presented=0 WHERE id=? AND phase='awaiting'",this.room),
      this.sql("UPDATE dental_operations SET status='failed',error='CONFIRMATION_STALE' WHERE conversation=? AND event=? AND status='in_progress'",this.room,event)],"CONFIRMATION_STALE");
  }
  async authorize(event:string,proposalId:string,revision:number) {
    const {digest:hash}=await this.storedProposal(proposalId,revision);
    const replay=await this.sql("SELECT * FROM dental_operations WHERE event=? AND conversation=?",event,this.room).first<Operation>();
    if(replay) {
      check(replay.proposal===proposalId && replay.revision===revision && replay.digest===hash,"IDEMPOTENCY_CONFLICT");return replay.id;
    }
    const op=id("operation");
    await this.guarded([
      this.guard("SELECT 1 FROM dental_conversations c JOIN dental_events e ON e.id=c.event AND e.conversation=c.id AND e.epoch=c.epoch WHERE c.id=? AND c.patient=? AND e.id=? AND c.speaking=0 AND c.presented=1 AND c.phase='awaiting' AND c.proposal=e.proposal AND c.revision=e.revision AND e.proposal=? AND e.revision=?",this.room,this.patient,event,proposalId,revision),
      this.sql("INSERT INTO dental_operations SELECT ?,id,patient,event,epoch,proposal,revision,?,'in_progress',NULL FROM dental_conversations WHERE id=? ON CONFLICT(event) DO NOTHING",op,hash,this.room)
    ],"CONFIRMATION_STALE");
    const saved=await this.sql("SELECT id FROM dental_operations WHERE conversation=? AND event=? AND digest=?",this.room,event,hash).first<{id:string}>();
    check(saved,"CONFIRMATION_STALE");return saved.id;
  }
  private async operation(op:string) {
    const row=await this.sql("SELECT * FROM dental_operations WHERE id=? AND conversation=? AND patient=?",op,this.room,this.patient).first<Operation>();
    check(row,"FORBIDDEN_OR_NOT_FOUND");return row;
  }
  async recentOperations() {
    return (await this.sql("SELECT id AS operation_id,status FROM dental_operations WHERE conversation=? AND patient=? ORDER BY rowid DESC LIMIT 3",this.room,this.patient).all<{operation_id:string;status:string}>()).results;
  }
  async pendingOperations() {
    return (await this.sql("SELECT id AS operation_id,status FROM dental_operations WHERE conversation=? AND patient=? AND status='in_progress'",this.room,this.patient)
      .all<{operation_id:string;status:string}>()).results;
  }
  async status(op:string) {
    const o=await this.operation(op);
    const row=await this.sql("SELECT data FROM dental_appointments WHERE operation=? AND clinic_id=? AND patient=?",op,clinic,this.patient).first<{data:string}>();
    const appt=row ? JSON.parse(row.data) as Appointment : null;
    const status=appt ? "succeeded" : o.status==="succeeded" ? "unknown" : o.status;
    const unavailableStart = status==="failed" && o.error==="SLOT_UNAVAILABLE"
      ? (await this.storedProposal(o.proposal,o.revision)).proposal.starts_at_local : undefined;
    return {operation_id:op,operation_kind:"create_appointment",status,authoritative:status!=="unknown",unavailable_start:unavailableStart,appointment_id:appt?.appointment_id ?? null,
      appointment_summary:appt,error_code:o.error,next_action:appt?"report_saved_result":status==="failed"?"report_failure":"lookup_operation"};
  }
  private async savedResult(op:string,replay:boolean) {
    const status=await this.status(op);
    check(status.status==="succeeded" && status.appointment_summary,"OUTCOME_UNKNOWN",{operation_id:op});
    const row=await this.sql("SELECT count(*) AS n FROM dental_occupancy WHERE clinic_id=? AND appointment=?",clinic,status.appointment_id).first<{n:number}>();
    return {operation_id:op,operation_status:"succeeded",idempotency_replay:replay,appointment:status.appointment_summary,occupancy_row_count:row!.n};
  }
  async confirm(op:string) {
    const o=await this.operation(op);
    if(o.status==="succeeded") return this.savedResult(op,true);
    check(o.status==="in_progress",o.error ?? "CONFIRMATION_STALE");
    const {proposal:p,digest:hash}=await this.storedProposal(o.proposal,o.revision);
    check(o.digest===hash,"IDEMPOTENCY_CONFLICT");
    try {
      const {row,rules,evidenceRow,policyGuards}=await this.recheck(p,p.policy_evidence_id);
      // Recheck the injected clock after the source reads. In particular, an expiry while a
      // verification is in flight cannot silently carry a member entitlement into the commit.
      const current=verifyAccount(JSON.parse(row.data),rules,this.now());
      check(current.membership.effective_plan===p.effective_plan,"ACCOUNT_CHANGED",current.booking_window);
      const day=p.starts_at_local.slice(0,10);
      check(day>=current.booking_window.earliest_local_date && day<=current.booking_window.latest_local_date_inclusive,"DATE_OUTSIDE_WINDOW",current.booking_window);
      await this.guarded([
        this.guard("SELECT 1 FROM dental_operations o JOIN dental_conversations c ON c.id=o.conversation WHERE o.id=? AND o.status='in_progress' AND c.patient=o.patient AND c.speaking=0 AND c.phase='awaiting' AND c.presented=1 AND c.event=o.event AND c.epoch=o.epoch AND c.proposal=o.proposal AND c.revision=o.revision AND o.digest=?",op,hash),
        this.guard("SELECT 1 FROM dental_rules r JOIN dental_accounts a USING(clinic_id) JOIN dental_evidence e ON e.conversation=? WHERE r.clinic_id=? AND r.config=? AND r.blocks=? AND a.patient_id=? AND a.data=? AND e.id=? AND e.data=?",this.room,clinic,row.config,row.blocks,this.patient,row.data,p.policy_evidence_id,evidenceRow),
        ...policyGuards,
        ...this.scope.singleUpcoming?[this.sql("INSERT INTO dental_single_booking_guard SELECT CASE WHEN EXISTS(SELECT 1 "+upcomingBooking+") THEN 0 ELSE 1 END",clinic,this.patient,iso(this.now()))]:[],
        ...appointmentStatements(this.db,{...restrictedFields(p),rules_id:p.rules_id,rules_version:p.rules_version,policy_evidence_id:p.policy_evidence_id,proposal_id:p.proposal_id,proposal_revision:p.proposal_revision,effective_plan:p.effective_plan},this.patient,op,id("appointment"),p.timezone,rules.commit.occupancy_cell_minutes),
        this.sql("UPDATE dental_operations SET status='succeeded' WHERE id=?",op),
        this.sql("UPDATE dental_conversations SET phase='confirmed',presented=0 WHERE id=?",this.room)
      ],"CONFIRMATION_STALE");
    } catch(error) {
      // A lost response or a duplicate dispatch can follow a successful commit. Resolve the existing handle first.
      const observed=await this.status(op).catch(()=>null);
      if(observed?.status==="succeeded") return this.savedResult(op,true);
      if(observed?.status==="failed") throw new DentalError(observed.error_code ?? "CONFIRMATION_STALE");
      let failure=error instanceof DentalError?error:null;
      if(String(error).includes("UNIQUE constraint failed: dental_occupancy")) {
        try {await this.recheck(p,p.policy_evidence_id);} catch(e) {if(e instanceof DentalError) failure=e;}
        failure??=new DentalError("SLOT_UNAVAILABLE");
      }
      if (!failure && isSqliteConstraintError(error)) failure=new DentalError("BOOKING_WRITE_FAILED");
      if(failure) {
        // A competing dispatch may have won, or the failure update itself may have lost its reply.
        // Only a durable terminal outcome can be reported to the caller.
        try {
          await this.sql("UPDATE dental_operations SET status='failed',error=? WHERE id=? AND status='in_progress'",failure.code,op).run();
        } catch {
          // Read the original operation even if the failure marker was not acknowledged.
        }
        const terminal=await this.status(op).catch(()=>null);
        if(terminal?.status==="succeeded") return this.savedResult(op,true);
        if(terminal?.status==="failed") {
          if(terminal.error_code===failure.code) throw failure;
          throw new DentalError(terminal.error_code ?? "CONFIRMATION_STALE");
        }
      }
      throw new DentalError("OUTCOME_UNKNOWN",{operation_id:op});
    }
    try{return await this.savedResult(op,false);}catch{throw new DentalError("OUTCOME_UNKNOWN",{operation_id:op});}
  }
  async appointments(from?:string,to?:string) {
    if(from!==undefined || to!==undefined) check(from && to && validDate(from) && validDate(to) && from<=to && to<=addDays(from,366),"INVALID_ARGUMENT");
    const rows=await this.sql("SELECT data FROM dental_appointments WHERE clinic_id=? AND patient=? AND (? IS NULL OR substr(json_extract(data,'$.starts_at_local'),1,10) BETWEEN ? AND ?) ORDER BY json_extract(data,'$.starts_at_utc')",
      clinic,this.patient,from??null,from??null,to??null).all<{data:string}>();
    return {patient_id:this.patient,appointments:rows.results.map(r=>JSON.parse(r.data) as Appointment)};
  }
  async currentDemoBooking() {
    if (!this.scope.singleUpcoming) return null;
    const row=await this.sql("SELECT data "+upcomingBooking+" ORDER BY julianday(json_extract(data,'$.starts_at_utc')) LIMIT 1",clinic,this.patient,iso(this.now())).first<{data:string}>();
    return row ? JSON.parse(row.data) as Appointment : null;
  }
  async escalate(reason:string,event:string,relatedOperationId:string|null=null) {
    check(ticketReasons.has(reason),"INVALID_ARGUMENT");
    const byOperation=reason==="OPERATION_OUTCOME_UNKNOWN";
    if(byOperation) check(relatedOperationId,"INVALID_ARGUMENT");
    if(relatedOperationId) await this.operation(relatedOperationId);
    const ticket={ticket_id:id("ticket"),status:"pending_human_review",reason_code:reason,related_operation_id:relatedOperationId,created_at:iso(this.now()),delivery_kind:"persisted_mock_handoff",human_has_responded:false};
    // Each unknown operation is one issue, even when later user events request another status check.
    // Match legacy rows by their stored operation reference, preserving their ticket IDs and outcomes.
    const identity=byOperation ? "json_extract(data,'$.related_operation_id')=?" : "event=?";
    const lookup="SELECT data FROM dental_tickets WHERE conversation=? AND reason=? AND "+identity;
    const key=[this.room,reason,byOperation ? relatedOperationId! : event];
    await this.guarded([
      this.guard("SELECT 1 FROM dental_events WHERE id=? AND conversation=?",event,this.room),
      this.sql("INSERT INTO dental_tickets SELECT ?,?,?,?,? WHERE NOT EXISTS("+lookup+") ON CONFLICT(conversation,event,reason) DO NOTHING",
        ticket.ticket_id,this.room,event,reason,JSON.stringify(ticket),...key)
    ],"FORBIDDEN_OR_NOT_FOUND");
    const row=await this.sql(lookup+" ORDER BY rowid LIMIT 1",...key).first<{data:string}>();
    if(!row && await this.sql("SELECT 1 FROM dental_tickets WHERE conversation=? AND event=? AND reason=?",this.room,event,reason).first())
      throw new DentalError("IDEMPOTENCY_CONFLICT");
    check(row,"TOOL_UNAVAILABLE");
    const saved=JSON.parse(row.data) as typeof ticket;
    check(saved.related_operation_id===relatedOperationId,"IDEMPOTENCY_CONFLICT"); return saved;
  }
}



