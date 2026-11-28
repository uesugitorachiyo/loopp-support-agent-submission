export interface KnowledgeChecks {
    strategy: string;
    candidateCount: number;
    verifiedCount: number;
    rejectedCount: number;
}
export interface KnowledgeReview {
    id: string;
    question: string;
    followup: string;
    reason: string;
    checks: KnowledgeChecks;
    status: "pending" | "queued";
    ticketId: string | null;
    expiresAt: number;
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
// Room-scoped mock handoff only; no notification or external ticket service.
export class KnowledgeHandoffs {
    private sql: Pick<SqlStorage, "exec">;
    private transaction: <T>(operation: () => T) => T;
    private now: () => number;
    constructor(sql: Pick<SqlStorage, "exec">, transaction: <T>(operation: () => T) => T, now = Date.now) {
        this.sql = sql;
        this.transaction = transaction;
        this.now = now;
        sql.exec("CREATE TABLE IF NOT EXISTS loopp_knowledge_reviews (id TEXT PRIMARY KEY, question TEXT NOT NULL, followup TEXT NOT NULL, reason TEXT NOT NULL, checks TEXT NOT NULL, status TEXT NOT NULL, ticket_id TEXT, expires_at INTEGER NOT NULL)");
        sql.exec("CREATE TABLE IF NOT EXISTS loopp_knowledge_requests (request_id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL)");
    }
    private row(id: string) { const r = this.sql.exec<{
        id: string;
        question: string;
        followup: string;
        reason: string;
        checks: string;
        status: "pending" | "queued";
        ticket_id: string | null;
        expires_at: number;
    }>("SELECT * FROM loopp_knowledge_reviews WHERE id=?", id).toArray()[0]; return r ? { id: r.id, question: r.question, followup: r.followup, reason: r.reason, checks: JSON.parse(r.checks) as KnowledgeChecks, status: r.status, ticketId: r.ticket_id, expiresAt: r.expires_at } : undefined; }
    list() { return this.sql.exec<{
        id: string;
    }>("SELECT id FROM loopp_knowledge_reviews ORDER BY rowid DESC LIMIT 12").toArray().map(r => this.row(r.id)!); }
    offer(id: string, question: string, followup: string, reason: string, checks: KnowledgeChecks) {
        if (!UUID.test(id) || !question.trim() || question.length > 1000 || followup.length > 1000)
            throw Error("Invalid knowledge review");
        this.sql.exec("INSERT OR IGNORE INTO loopp_knowledge_reviews VALUES (?,?,?,?,?,'pending',NULL,?)", id, question, followup, reason, JSON.stringify(checks), this.now() + 600000);
        return this.row(id)!;
    }
    confirm(id: string, requestId: string, confirmed: boolean) {
        if (!UUID.test(id) || !UUID.test(requestId) || confirmed !== true)
            return { status: "explicit_confirmation_required" as const };
        return this.transaction(() => {
            const prior = this.sql.exec<{
                proposal_id: string;
            }>("SELECT proposal_id FROM loopp_knowledge_requests WHERE request_id=?", requestId).toArray()[0];
            if (prior && prior.proposal_id !== id)
                return { status: "request_id_conflict" as const };
            const r = this.row(id);
            if (!r)
                return { status: "review_not_found" as const };
            if (r.status === "pending" && r.expiresAt <= this.now())
                return { status: "review_expired" as const };
            if (r.status === "pending")
                this.sql.exec("UPDATE loopp_knowledge_reviews SET status='queued',ticket_id=? WHERE id=? AND status='pending'", crypto.randomUUID(), id);
            this.sql.exec("INSERT OR IGNORE INTO loopp_knowledge_requests VALUES (?,?)", requestId, id);
            return { status: r.status === "queued" ? "already_queued" as const : "queued" as const, review: this.row(id)! };
        });
    }
}
