// Synthetic actions only; no payment or messaging service.
import { REFUND_RULE_SCHEMA, extractRefundRule, verifiedRule, type RefundRule } from "../policy/refund-rules.ts";
import { validReference } from "./references.ts";
export const WORKFLOW_SCHEMA = [
    REFUND_RULE_SCHEMA,
    "CREATE TABLE IF NOT EXISTS loopp_demo_accounts (actor TEXT PRIMARY KEY, tier TEXT NOT NULL, contract_status TEXT NOT NULL, rule_set TEXT NOT NULL DEFAULT '')",
    "CREATE TABLE IF NOT EXISTS loopp_demo_cases (actor TEXT NOT NULL, case_id TEXT NOT NULL, order_ref TEXT NOT NULL, original_charge TEXT NOT NULL, duplicate_charge TEXT NOT NULL, amount INTEGER NOT NULL, currency TEXT NOT NULL, charge_day TEXT NOT NULL, verified INTEGER NOT NULL, duplicate_verified INTEGER NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(actor,case_id))",
    "CREATE TABLE IF NOT EXISTS loopp_demo_proposals (id TEXT PRIMARY KEY, actor TEXT NOT NULL, case_id TEXT NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL, currency TEXT NOT NULL, target_charge TEXT NOT NULL, revision INTEGER NOT NULL, policy_version TEXT NOT NULL, policy_hash TEXT NOT NULL, policy_text TEXT NOT NULL, policy_url TEXT NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, order_ref TEXT NOT NULL DEFAULT '', basis_json TEXT NOT NULL DEFAULT '', policy_title TEXT NOT NULL DEFAULT '', currency_exponent INTEGER NOT NULL DEFAULT 2)",
    "CREATE INDEX IF NOT EXISTS loopp_demo_proposals_actor ON loopp_demo_proposals(actor,case_id)",
    "CREATE TABLE IF NOT EXISTS loopp_demo_refunds (actor TEXT NOT NULL, target_charge TEXT NOT NULL, receipt_id TEXT UNIQUE NOT NULL, case_id TEXT NOT NULL, proposal_id TEXT NOT NULL, amount INTEGER NOT NULL, currency TEXT NOT NULL, policy_hash TEXT NOT NULL, created_at INTEGER NOT NULL, currency_exponent INTEGER NOT NULL DEFAULT 2, PRIMARY KEY(actor,target_charge))",
    "CREATE TABLE IF NOT EXISTS loopp_demo_handoffs (actor TEXT NOT NULL, case_id TEXT NOT NULL, receipt_id TEXT UNIQUE NOT NULL, proposal_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(actor,case_id))",
    "CREATE TABLE IF NOT EXISTS loopp_demo_action_requests (actor TEXT NOT NULL, request_id TEXT NOT NULL, proposal_id TEXT NOT NULL, receipt_id TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(actor,request_id))",
    "CREATE TABLE IF NOT EXISTS loopp_demo_action_audit (actor TEXT NOT NULL, event_id TEXT NOT NULL, step TEXT NOT NULL, case_id TEXT NOT NULL, detail TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(actor,event_id))"
];
export interface DemoCase {
    actor: string;
    case_id: string;
    order_ref: string;
    original_charge: string;
    duplicate_charge: string;
    amount: number;
    currency: string;
    charge_day: string;
    verified: number;
    duplicate_verified: number;
    revision: number;
}
export interface AccountCheck {
    status: string;
    record?: Readonly<DemoCase>;
    tier: string | null;
    contractStatus: string | null;
    ruleSet: string | null;
}
interface PolicyRecord {
    document_id: string;
    version: string;
    title: string;
    source_hash: string;
    body: string;
    rule_json: string;
    rule_set: string;
    projection_hash: string;
}
export interface PolicyCheck {
    policy?: Readonly<PolicyRecord>;
    rule?: Readonly<RefundRule>;
    days: number | null;
    supported: boolean;
    sourceText?: string;
    lineStart?: number;
    lineEnd?: number;
}
export interface Proposal {
    id: string;
    actor: string;
    case_id: string;
    kind: "refund" | "handoff";
    amount: number;
    currency: string;
    currency_exponent: number;
    target_charge: string;
    revision: number;
    policy_version: string;
    policy_hash: string;
    policy_text: string;
    policy_url: string;
    policy_title: string;
    basis_json: string;
    expires_at: number;
    status: string;
    reason: string;
    order_ref: string;
}
export interface Receipt {
    receipt_id: string;
    case_id: string;
    proposal_id: string;
    kind: "refund" | "handoff";
    amount?: number;
    currency?: string;
    currency_exponent?: number;
    target_charge?: string;
    reason?: string;
    created_at: number;
}
export interface WorkflowTrace {
    step: string;
    outcome: string;
}
export interface Review {
    status: string;
    caseId?: string;
    proposal?: Omit<Proposal, "actor" | "basis_json">;
    receipt?: Receipt;
    trace: WorkflowTrace[];
}
export interface WorkflowMeter {
    rowsRead: number;
    rowsWritten: number;
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const publicProposal = ({ actor: _actor, basis_json: _basis, ...proposal }: Proposal) => proposal;
const day = (now: number) => new Date(now).toISOString().slice(0, 10);
export const formatMinorAmount = (amount: number, exponent = 2) => (amount / 10 ** exponent).toFixed(exponent);
// These predicates bind every approved customer field, including changes that
// do not increment revision, inside the transaction that writes the effect.
const SNAPSHOT_MATCH = "c.revision=json_extract(p.basis_json,'$.record.revision') AND c.order_ref=json_extract(p.basis_json,'$.record.orderRef') AND c.original_charge=json_extract(p.basis_json,'$.record.originalCharge') AND c.duplicate_charge=json_extract(p.basis_json,'$.record.duplicateCharge') AND c.amount=json_extract(p.basis_json,'$.record.amount') AND c.currency=json_extract(p.basis_json,'$.record.currency') AND c.charge_day=json_extract(p.basis_json,'$.record.chargeDay') AND c.verified=json_extract(p.basis_json,'$.record.verified') AND c.duplicate_verified=json_extract(p.basis_json,'$.record.duplicateVerified') AND a.tier=json_extract(p.basis_json,'$.account.tier') AND a.contract_status=json_extract(p.basis_json,'$.account.contractStatus') AND a.rule_set=json_extract(p.basis_json,'$.account.ruleSet')";
const ACTIVE_RULES = "SELECT count(*) FROM loopp_refund_rules rr JOIN loopp_policy_documents dd ON dd.document_id=rr.document_id AND dd.version=rr.policy_version WHERE rr.rule_set=a.rule_set AND dd.effective_from<=? AND (dd.effective_to IS NULL OR dd.effective_to>?)";
export class DemoWorkflow {
    private db: D1Database;
    private actor: string;
    private now: () => number;
    readonly meter: WorkflowMeter;
    private accountChecks = new WeakSet<object>();
    private policyChecks = new WeakSet<object>();
    constructor(db: D1Database, actor: string, now = Date.now, meter: WorkflowMeter = { rowsRead: 0, rowsWritten: 0 }) {
        if (!UUID.test(actor))
            throw Error("Missing authenticated synthetic actor");
        this.db = db;
        this.actor = actor;
        this.now = now;
        this.meter = meter;
    }
    private async all<T>(sql: string, ...args: (string | number)[]) { const result = await this.db.prepare(sql).bind(...args).all<T>(); this.meter.rowsRead += result.meta?.rows_read ?? 0; this.meter.rowsWritten += result.meta?.rows_written ?? 0; return result.results; }
    private async batch(statements: D1PreparedStatement[]) { const results = await this.db.batch(statements); for (const result of results) {
        this.meter.rowsRead += result.meta?.rows_read ?? 0;
        this.meter.rowsWritten += result.meta?.rows_written ?? 0;
    } return results; }
    async initialize() {
        // Additive only. Legacy proposals have no basis and cannot authorize effects.
        await this.batch(WORKFLOW_SCHEMA.map(sql => this.db.prepare(sql)));
        for (const [table, column, definition] of [
            ["loopp_demo_accounts", "rule_set", "TEXT NOT NULL DEFAULT ''"],
            ["loopp_demo_proposals", "order_ref", "TEXT NOT NULL DEFAULT ''"],
            ["loopp_demo_proposals", "basis_json", "TEXT NOT NULL DEFAULT ''"],
            ["loopp_demo_proposals", "policy_title", "TEXT NOT NULL DEFAULT ''"],
            ["loopp_demo_proposals", "currency_exponent", "INTEGER NOT NULL DEFAULT 2"],
            ["loopp_demo_refunds", "currency_exponent", "INTEGER NOT NULL DEFAULT 2"]
        ]) {
            const columns = await this.all<{
                name: string;
            }>("PRAGMA table_info(" + table + ")");
            if (!columns.some(c => c.name === column))
                try {
                    await this.batch([this.db.prepare("ALTER TABLE " + table + " ADD COLUMN " + column + " " + definition)]);
                }
                catch (error) {
                    if (!(await this.all<{
                        name: string;
                    }>("PRAGMA table_info(" + table + ")")).some(c => c.name === column))
                        throw error;
                }
        }
    }
    private async audit(caseId: string, trace: WorkflowTrace[]) { await this.batch(trace.map(item => this.db.prepare("INSERT INTO loopp_demo_action_audit VALUES (?,?,?,?,?,?)").bind(this.actor, crypto.randomUUID(), item.step, caseId, item.outcome, this.now()))); }
    private async receiptFor(p: Proposal): Promise<Receipt | undefined> {
        return p.kind === "refund" ? (await this.all<Receipt>("SELECT receipt_id,case_id,proposal_id,'refund' AS kind,amount,currency,currency_exponent,target_charge,created_at FROM loopp_demo_refunds WHERE actor=? AND target_charge=?", this.actor, p.target_charge))[0] : (await this.all<Receipt>("SELECT receipt_id,case_id,proposal_id,'handoff' AS kind,reason,created_at FROM loopp_demo_handoffs WHERE actor=? AND case_id=?", this.actor, p.case_id))[0];
    }
    async verifyCustomerAccount(caseId: string, orderReference: string): Promise<Readonly<AccountCheck>> {
        const record = validReference(caseId) && validReference(orderReference) ? (await this.all<DemoCase>("SELECT * FROM loopp_demo_cases WHERE actor=? AND case_id=? AND order_ref=?", this.actor, caseId, orderReference))[0] : undefined;
        const account = record ? (await this.all<{
            tier: string;
            contract_status: string;
            rule_set: string;
        }>("SELECT tier,contract_status,rule_set FROM loopp_demo_accounts WHERE actor=?", this.actor))[0] : undefined;
        const checked = Object.freeze({ status: record ? "owned_order_found" : "not_found_or_wrong_order", ...(record ? { record: Object.freeze(record) } : {}), tier: account?.tier ?? null, contractStatus: account?.contract_status ?? null, ruleSet: account?.rule_set ?? null });
        this.accountChecks.add(checked);
        return checked;
    }
    async retrieveRefundPolicy(account?: Readonly<AccountCheck>): Promise<Readonly<PolicyCheck>> {
        let policy: PolicyRecord | undefined, parsed: ReturnType<typeof extractRefundRule> = undefined;
        if (account && this.accountChecks.has(account) && account.record && account.ruleSet) {
            const policies = await this.all<PolicyRecord>("SELECT d.document_id,d.version,d.title,d.source_hash,d.body,r.rule_json,r.rule_set,r.source_hash AS projection_hash FROM loopp_refund_rules r JOIN loopp_policy_documents d ON d.document_id=r.document_id AND d.version=r.policy_version WHERE r.rule_set=? AND d.effective_from<=? AND (d.effective_to IS NULL OR d.effective_to>?)", account.ruleSet, day(this.now()), day(this.now()));
            if (policies.length === 1) {
                try {
                    const candidate = policies[0];
                    const value = await verifiedRule(candidate.body, candidate.source_hash, candidate.rule_json);
                    if (value && candidate.projection_hash === candidate.source_hash && value.rule.ruleSet === account.ruleSet) {
                        policy = candidate;
                        parsed = value;
                    }
                }
                catch { /* Missing, malformed or conflicting rules require human review. */ }
            }
        }
        const rule = parsed?.rule;
        if (rule) {
            Object.freeze(rule.eligibleTiers);
            Object.freeze(rule.eligibleStatuses);
            rule.currencies.forEach(Object.freeze);
            Object.freeze(rule.currencies);
            Object.freeze(rule);
        }
        const checked = Object.freeze({ ...(policy ? { policy: Object.freeze(policy) } : {}), ...(rule ? { rule } : {}), days: rule?.reportWindowDays ?? null, supported: !!policy && !!rule, sourceText: parsed?.text, lineStart: parsed?.lineStart, lineEnd: parsed?.lineEnd });
        this.policyChecks.add(checked);
        return checked;
    }
    refundDecision(account: Readonly<AccountCheck>, policy: Readonly<PolicyCheck>) {
        const record = account.record, rule = policy.rule;
        const supportedAccount = !!rule && rule.eligibleTiers.includes(account.tier ?? "") && rule.eligibleStatuses.includes(account.contractStatus ?? "");
        const age = record ? (Date.parse(day(this.now())) - Date.parse(record.charge_day)) / 86400000 : NaN;
        const eligible = !!record && policy.supported && supportedAccount && record.verified === 1 && record.duplicate_verified === 1 && record.original_charge !== record.duplicate_charge && Number.isSafeInteger(record.amount) && record.amount > 0 && !!rule?.currencies.some(c => c.code === record.currency) && Number.isInteger(age) && age >= 0 && age <= rule.reportWindowDays;
        const reason = (!account.tier || !account.contractStatus) ? "account_context_unavailable" : !record?.verified ? "account_verification_required" : !policy.supported ? "policy_unavailable_or_unsupported" : !supportedAccount ? "contract_or_tier_requires_human_review" : !record.duplicate_verified ? "duplicate_not_verified" : !eligible ? "outside_policy_or_invalid_record" : "verified_duplicate";
        return { eligible, reason };
    }
    private basis(account: Readonly<AccountCheck>, policy: Readonly<PolicyCheck>) {
        const c = account.record!;
        return JSON.stringify({ account: { tier: account.tier, contractStatus: account.contractStatus, ruleSet: account.ruleSet }, record: { revision: c.revision, orderRef: c.order_ref, originalCharge: c.original_charge, duplicateCharge: c.duplicate_charge, amount: c.amount, currency: c.currency, chargeDay: c.charge_day, verified: c.verified, duplicateVerified: c.duplicate_verified }, policy: policy.policy ? { id: policy.policy.document_id, version: policy.policy.version, hash: policy.policy.source_hash, rule: policy.rule } : null });
    }
    async prepareReviewedProposal(account: Readonly<AccountCheck>, checked: Readonly<PolicyCheck>, wantHandoff = false): Promise<Review> {
        if (!this.accountChecks.has(account) || !this.policyChecks.has(checked) || !account.record || account.record.actor !== this.actor || checked.rule && checked.rule.ruleSet !== account.ruleSet)
            return { status: "invalid_or_missing_tool_prerequisite", trace: [] };
        const c = account.record, policy = checked.policy, decision = this.refundDecision(account, checked), kind = wantHandoff || !decision.eligible ? "handoff" : "refund";
        const trace: WorkflowTrace[] = [{ step: "lookup_case", outcome: "owned_order_found" }, { step: "read_current_policy", outcome: checked.supported ? "single_supported_version" : "policy_unavailable_or_unsupported" }, { step: "check_eligibility", outcome: decision.reason }];
        const basis = this.basis(account, checked);
        const existing = (await this.all<Proposal>("SELECT * FROM loopp_demo_proposals WHERE actor=? AND case_id=? AND kind=? AND basis_json=? AND status='pending' AND expires_at>? ORDER BY expires_at DESC LIMIT 1", this.actor, c.case_id, kind, basis, this.now()))[0];
        const proposal: Proposal = existing ?? { id: crypto.randomUUID(), actor: this.actor, case_id: c.case_id, kind, amount: c.amount, currency: c.currency, currency_exponent: checked.rule?.currencies.find(item => item.code === c.currency)?.minorUnit ?? 2, target_charge: c.duplicate_charge, revision: c.revision, policy_version: policy?.version ?? "unavailable", policy_hash: policy?.source_hash ?? "unavailable", policy_title: policy?.title ?? "", policy_text: checked.sourceText ?? "No supported current refund rules; human review required.", policy_url: policy ? "/api/policy-sources/" + policy.document_id + "/" + policy.version + "#L" + checked.lineStart + "-L" + checked.lineEnd : "", basis_json: basis, expires_at: this.now() + 10 * 60000, status: "pending", reason: wantHandoff && decision.eligible ? "customer_requested_review" : decision.reason, order_ref: c.order_ref };
        if (!existing)
            await this.batch([this.db.prepare("INSERT INTO loopp_demo_proposals (id,actor,case_id,kind,amount,currency,currency_exponent,target_charge,revision,policy_version,policy_hash,policy_title,policy_text,policy_url,basis_json,expires_at,status,reason,order_ref) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(proposal.id, proposal.actor, proposal.case_id, proposal.kind, proposal.amount, proposal.currency, proposal.currency_exponent, proposal.target_charge, proposal.revision, proposal.policy_version, proposal.policy_hash, proposal.policy_title, proposal.policy_text, proposal.policy_url, proposal.basis_json, proposal.expires_at, proposal.status, proposal.reason, proposal.order_ref)]);
        const receipt = await this.receiptFor(proposal);
        trace.push({ step: receipt ? "read_committed_receipt" : "prepare_confirmation", outcome: receipt ? receipt.receipt_id : kind + "_awaiting_explicit_confirmation" });
        await this.audit(c.case_id, trace);
        return { status: receipt ? "already_committed" : "awaiting_confirmation", caseId: c.case_id, proposal: publicProposal(proposal), ...(receipt ? { receipt } : {}), trace };
    }
    async review(caseId: string, orderReference: string, wantHandoff = false): Promise<Review> {
        if (!validReference(caseId) || !validReference(orderReference))
            return { status: "reference_required", trace: [{ step: "validate_references", outcome: "rejected" }] };
        const account = await this.verifyCustomerAccount(caseId, orderReference);
        if (!account.record) {
            const trace = [{ step: "lookup_case", outcome: "not_found_or_wrong_order" }];
            await this.audit(caseId, trace);
            return { status: "not_found_or_wrong_order", trace };
        }
        return this.prepareReviewedProposal(account, await this.retrieveRefundPolicy(account), wantHandoff);
    }
    private async stale(id: string, status: string): Promise<Review> { await this.batch([this.db.prepare("UPDATE loopp_demo_proposals SET status='stale' WHERE actor=? AND id=? AND status='pending'").bind(this.actor, id)]); return { status, trace: [{ step: "revalidate_approval_basis", outcome: "new_review_required" }] }; }
    async confirm(proposalId: string, requestId: string, confirmed: boolean, signal?: AbortSignal): Promise<Review> {
        if (!UUID.test(proposalId) || !UUID.test(requestId) || confirmed !== true)
            return { status: "explicit_confirmation_required", trace: [{ step: "confirm", outcome: "rejected" }] };
        const p = (await this.all<Proposal>("SELECT * FROM loopp_demo_proposals WHERE actor=? AND id=?", this.actor, proposalId))[0];
        if (!p)
            return { status: "proposal_not_found", trace: [{ step: "confirm", outcome: "rejected" }] };
        const prior = (await this.all<{
            proposal_id: string;
        }>("SELECT proposal_id FROM loopp_demo_action_requests WHERE actor=? AND request_id=?", this.actor, requestId))[0];
        if (prior && prior.proposal_id !== proposalId)
            return { status: "request_id_conflict", trace: [{ step: "confirm", outcome: "rejected" }] };
        const priorReceipt = await this.receiptFor(p);
        if (priorReceipt) {
            await this.batch([this.db.prepare("INSERT INTO loopp_demo_action_requests VALUES (?,?,?,?,?) ON CONFLICT(actor,request_id) DO NOTHING").bind(this.actor, requestId, proposalId, priorReceipt.receipt_id, p.kind)]);
            const bound = (await this.all<{
                proposal_id: string;
            }>("SELECT proposal_id FROM loopp_demo_action_requests WHERE actor=? AND request_id=?", this.actor, requestId))[0];
            if (bound?.proposal_id !== proposalId)
                return { status: "request_id_conflict", trace: [{ step: "reconcile_receipt", outcome: "request_id_conflict" }] };
            return { status: "already_committed", caseId: p.case_id, proposal: publicProposal(p), receipt: priorReceipt, trace: [{ step: "reconcile_receipt", outcome: priorReceipt.receipt_id }] };
        }
        if (signal?.aborted)
            return { status: "cancelled_before_commit", trace: [{ step: "confirm", outcome: "cancelled" }] };
        if (p.expires_at <= this.now())
            return { status: "proposal_expired", trace: [{ step: "confirm", outcome: "rejected" }] };
        if (p.status !== "pending" || !p.basis_json)
            return this.stale(p.id, "approval_basis_changed");
        const account = await this.verifyCustomerAccount(p.case_id, p.order_ref), checked = await this.retrieveRefundPolicy(account);
        if (p.kind === "refund" && (!checked.policy || checked.policy.source_hash !== p.policy_hash || checked.policy.version !== p.policy_version))
            return this.stale(p.id, "policy_changed_or_unavailable");
        if (!account.record || this.basis(account, checked) !== p.basis_json || p.kind === "refund" && !this.refundDecision(account, checked).eligible)
            return this.stale(p.id, "approval_basis_changed");
        const stamp = this.now(), receiptId = crypto.randomUUID(), statements: D1PreparedStatement[] = [];
        const from = " FROM loopp_demo_proposals p JOIN loopp_demo_cases c ON c.actor=p.actor AND c.case_id=p.case_id JOIN loopp_demo_accounts a ON a.actor=p.actor ";
        const where = "p.actor=? AND p.id=? AND p.status='pending' AND p.expires_at>? AND " + SNAPSHOT_MATCH + " AND NOT EXISTS (SELECT 1 FROM loopp_demo_action_requests WHERE actor=p.actor AND request_id=? AND proposal_id<>p.id)";
        if (p.kind === "refund") {
            const policy = checked.policy!;
            statements.push(this.db.prepare("INSERT INTO loopp_demo_refunds (actor,target_charge,receipt_id,case_id,proposal_id,amount,currency,policy_hash,created_at,currency_exponent) SELECT p.actor,p.target_charge,?,p.case_id,p.id,p.amount,p.currency,p.policy_hash,?,p.currency_exponent" + from + "JOIN loopp_refund_rules r ON r.rule_set=a.rule_set JOIN loopp_policy_documents d ON d.document_id=r.document_id AND d.version=r.policy_version WHERE " + where + " AND p.kind='refund' AND d.document_id=? AND d.version=p.policy_version AND d.source_hash=p.policy_hash AND r.source_hash=d.source_hash AND r.rule_json=? AND d.body=? AND d.effective_from<=? AND (d.effective_to IS NULL OR d.effective_to>?) AND (" + ACTIVE_RULES + ")=1 AND julianday(?)-julianday(c.charge_day) BETWEEN 0 AND json_extract(r.rule_json,'$.reportWindowDays') ON CONFLICT(actor,target_charge) DO NOTHING").bind(receiptId, stamp, this.actor, p.id, stamp, requestId, policy.document_id, policy.rule_json, policy.body, day(stamp), day(stamp), day(stamp), day(stamp), day(stamp)));
        }
        else {
            statements.push(this.db.prepare("INSERT INTO loopp_demo_handoffs SELECT p.actor,p.case_id,?,p.id,p.reason,?" + from + "WHERE " + where + " AND p.kind='handoff' ON CONFLICT(actor,case_id) DO NOTHING").bind(receiptId, stamp, this.actor, p.id, stamp, requestId));
        }
        const table = p.kind === "refund" ? "loopp_demo_refunds" : "loopp_demo_handoffs", join = p.kind === "refund" ? "r.target_charge=p.target_charge" : "r.case_id=p.case_id";
        statements.push(this.db.prepare("INSERT INTO loopp_demo_action_requests SELECT p.actor,?,p.id,r.receipt_id,? FROM loopp_demo_proposals p JOIN " + table + " r ON r.actor=p.actor AND " + join + " WHERE p.actor=? AND p.id=? ON CONFLICT(actor,request_id) DO NOTHING").bind(requestId, p.kind, this.actor, p.id));
        statements.push(this.db.prepare("UPDATE loopp_demo_proposals SET status='committed' WHERE actor=? AND id=? AND EXISTS (SELECT 1 FROM loopp_demo_action_requests WHERE actor=? AND request_id=? AND proposal_id=?)").bind(this.actor, p.id, this.actor, requestId, p.id));
        statements.push(this.db.prepare("INSERT INTO loopp_demo_action_audit SELECT actor,request_id,'commit_receipt',?,receipt_id,? FROM loopp_demo_action_requests WHERE actor=? AND request_id=? AND proposal_id=? ON CONFLICT(actor,event_id) DO NOTHING").bind(p.case_id, stamp, this.actor, requestId, p.id));
        if (signal?.aborted)
            return { status: "cancelled_before_commit", trace: [{ step: "confirm", outcome: "cancelled" }] };
        // After dispatch, cancellation or lost acknowledgement never implies rollback.
        let acknowledged = false;
        try {
            await this.batch(statements);
            acknowledged = true;
        }
        catch { /* Reconcile before any retry. */ }
        const request = (await this.all<{
            proposal_id: string;
        }>("SELECT proposal_id FROM loopp_demo_action_requests WHERE actor=? AND request_id=?", this.actor, requestId))[0];
        if (request?.proposal_id !== p.id)
            return acknowledged ? this.stale(p.id, "approval_basis_changed") : { status: "not_committed_or_unknown_reconcile_required", trace: [{ step: "readback", outcome: "no_matching_request" }] };
        const receipt = await this.receiptFor(p);
        return receipt ? { status: "committed", caseId: p.case_id, proposal: publicProposal(p), receipt, trace: [{ step: "commit_receipt", outcome: receipt.receipt_id }, { step: "readback", outcome: "verified" }] } : { status: "outcome_unknown_reconcile_required", trace: [{ step: "readback", outcome: "missing_receipt" }] };
    }
    async snapshot() {
        const proposals = await this.all<Proposal>("SELECT * FROM loopp_demo_proposals WHERE actor=? ORDER BY expires_at DESC LIMIT 12", this.actor);
        const refunds = await this.all<Receipt>("SELECT receipt_id,case_id,proposal_id,'refund' AS kind,amount,currency,currency_exponent,target_charge,created_at FROM loopp_demo_refunds WHERE actor=? ORDER BY created_at", this.actor);
        const handoffs = await this.all<Receipt>("SELECT receipt_id,case_id,proposal_id,'handoff' AS kind,reason,created_at FROM loopp_demo_handoffs WHERE actor=? ORDER BY created_at", this.actor);
        return { proposals: proposals.map(publicProposal), receipts: [...refunds, ...handoffs], meter: this.meter };
    }
}
export function workflowText(result: Review) {
    if (result.receipt)
        return result.receipt.kind === "refund" ? "Simulated refund recorded: " + result.receipt.currency + " " + formatMinorAmount(result.receipt.amount!, result.receipt.currency_exponent) + " for " + result.receipt.case_id + ". Receipt " + result.receipt.receipt_id + ". No real money moved." : "Demo human-review ticket " + result.receipt.receipt_id + " is queued for " + result.receipt.case_id + ". No real person has been contacted.";
    if (result.proposal) {
        const p = result.proposal;
        return p.kind === "refund" ? "Verified fictional duplicate for " + p.case_id + ". Review a simulated " + p.currency + " " + formatMinorAmount(p.amount, p.currency_exponent) + " refund, then use Confirm simulated refund. Nothing has been executed.\n[" + p.policy_title + " v" + p.policy_version + "](" + p.policy_url + ")" : "Human review is required for " + p.case_id + ": " + p.reason.replaceAll("_", " ") + ". Use Request demo human review to queue one ticket. Nothing has been executed.";
    }
    if (/unknown|reconcile_required/.test(result.status))
        return "The simulated action outcome is not yet verified. Reconnect and check saved receipts before trying again.";
    if (/basis_changed|policy_changed|new_review/.test(result.status))
        return "The approved customer or policy details changed. No new action was executed. Request a fresh review and confirm the new proposal.";
    return "No action was executed: " + result.status.replaceAll("_", " ") + ". Check the fictional case and order references, or request a new review.";
}
