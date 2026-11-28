// Trusted deployment settings only; daily-budget keeps shared AI admission,
// per-minute rate limits and confirmation guards while removing lifetime trial caps.
export function previewVoiceStartLimit(value?:string):number|null{if(value==="daily-budget")return null;const count=Number(value);return Number.isInteger(count)&&count>=1&&count<=3?count:3;}
export function previewTurnLimit(value?: string, dentalPreview = false): number | null {
    if (value === "daily-budget" || dentalPreview && !value?.trim()) return null;
    const count = Number(value);
    return Number.isInteger(count) && count >= 8 && count <= 12 ? count : 8;
}
export const VOICE_CALL_MAX_MS = 300_000;
export const PREVIEW_CHECKS_PER_MINUTE = 10;
export function previewCallMilliseconds(value?: string, local = false) {
    const seconds = Number(value);
    const maximum = VOICE_CALL_MAX_MS / 1000;
    return Number.isInteger(seconds) && seconds >= 25 && seconds <= maximum
        ? seconds * 1000 : local ? VOICE_CALL_MAX_MS : 25_000;
}
export type TurnStatus = "pending" | "completed" | "interrupted" | "failed";
export interface ConversationContext {
    dental?: import("./dental/agent.ts").DentalState;
    lastSources?: import("./policy/chunks.ts").PolicyChunk[];
    pendingQuestion?: string;
    lastQuery?: string;
    topics?: string[];
    policyReview?: {
        id: string;
        question: string;
        reason?: "ambiguity" | "insufficient_support";
    };
}
export type TurnReceipt = {
    request_id: string;
    source: "chat" | "voice";
    status: TurnStatus;
    input: string;
    prepared: string | null;
    created_at: number;
};
export type CompletedDentalOffer = {requestId:string;proposalId:string;revision:number};
// Room-local metadata extends the official SDK's message store. The SDK remains
// the only writer of user/assistant messages and the owner of the voice pipeline.
export class TurnLedger {
    private sql: Pick<SqlStorage, "exec">;
    private now: () => number;
    private maximumTurns:number|null;
    constructor(sql: Pick<SqlStorage, "exec">, now = Date.now,maximumTurns:number|null=8) {
        this.now = now;
        this.maximumTurns=maximumTurns===null?null:Number.isInteger(maximumTurns)&&maximumTurns>=8&&maximumTurns<=12?maximumTurns:8;
        this.sql = sql;
        sql.exec("CREATE TABLE IF NOT EXISTS loopp_turns (request_id TEXT PRIMARY KEY, source TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL, prepared TEXT, created_at INTEGER NOT NULL)");
        sql.exec("CREATE TABLE IF NOT EXISTS loopp_conversation_meta (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, context TEXT NOT NULL)");
        sql.exec("INSERT OR IGNORE INTO loopp_conversation_meta VALUES (1,0,'{}')");
        sql.exec("CREATE TABLE IF NOT EXISTS loopp_rate_events (request_id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
        sql.exec("CREATE TABLE IF NOT EXISTS loopp_confirmation_turns (request_id TEXT PRIMARY KEY)");
        sql.exec("CREATE TABLE IF NOT EXISTS loopp_message_context (sequence INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL, request_id TEXT NOT NULL, source TEXT NOT NULL)");
        sql.exec("CREATE TABLE IF NOT EXISTS loopp_dental_offers (request_id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL, revision INTEGER NOT NULL)");
    }
    get revision() { return this.sql.exec<{
        revision: number;
    }>("SELECT revision FROM loopp_conversation_meta WHERE id=1").toArray()[0].revision; }
    get context(): ConversationContext { return JSON.parse(this.sql.exec<{
        context: string;
    }>("SELECT context FROM loopp_conversation_meta WHERE id=1").toArray()[0].context); }
    bump() { this.sql.exec("UPDATE loopp_conversation_meta SET revision=revision+1 WHERE id=1"); }
    receipts() { return this.sql.exec<TurnReceipt>("SELECT * FROM loopp_turns ORDER BY created_at,request_id").toArray(); }
    recordMessage(role: string, content: string, requestId: string, source: string) {
        this.sql.exec("INSERT INTO loopp_message_context (role,content,request_id,source) VALUES (?,?,?,?)", role, content, requestId, source);
    }
    appendDentalTranscript() {
        // Each room owns its SQLite database. Sequence numbers also identify old
        // messages when a room is first opened after upgrading.
        this.sql.exec("CREATE TABLE IF NOT EXISTS loopp_transcript_markdown (sequence INTEGER PRIMARY KEY, markdown TEXT NOT NULL)");
        this.sql.exec(`INSERT INTO loopp_transcript_markdown (sequence,markdown)
            SELECT sequence,'## ' || role || ' (' || source || ')' || char(10,10) ||
                   '> ' || replace(content,char(10),char(10)||'> ') || char(10,10)
            FROM loopp_message_context WHERE sequence > (SELECT coalesce(max(sequence),0) FROM loopp_transcript_markdown)
            ORDER BY sequence`);
    }
    dentalTranscript() {
        this.appendDentalTranscript();
        const body=this.sql.exec<{markdown:string}>("SELECT markdown FROM loopp_transcript_markdown ORDER BY sequence").toArray().map(row=>row.markdown).join("");
        return body ? "# Conversation\n\n"+body : "";
    }
    dentalMessages(exceptRequest="") {
        return this.sql.exec<{role:string;content:string;requestId:string;source:string}>(`SELECT role,content,request_id AS requestId,source FROM loopp_message_context
            WHERE request_id<>? ORDER BY sequence`,exceptRequest).toArray();
    }
    latestCompletedReply() {
        return this.sql.exec<{content:string}>(`SELECT m.content FROM loopp_message_context m
            JOIN loopp_turns t ON t.request_id=m.request_id
            WHERE m.role='assistant' AND t.status='completed' ORDER BY m.sequence DESC LIMIT 1`).toArray()[0]?.content;
    }
    recordCompletedDentalOffer(requestId:string, proposalId:string, revision:number) {
        this.sql.exec(`INSERT INTO loopp_dental_offers (request_id,proposal_id,revision)
            SELECT t.request_id,?,? FROM loopp_turns t WHERE t.request_id=? AND t.status='completed'
            AND EXISTS (SELECT 1 FROM loopp_message_context m WHERE m.request_id=t.request_id AND m.role='assistant')
            ON CONFLICT(request_id) DO NOTHING`,proposalId,revision,requestId);
    }
    previousCompletedDentalOffer(currentRequestId:string) {
        // The SDK saves the new user message before invoking the agent. Inspect the
        // immediately preceding message, including any intervening incomplete user turn.
        return this.sql.exec<CompletedDentalOffer>(`SELECT p.request_id AS requestId,p.proposal_id AS proposalId,p.revision
            FROM (SELECT m.role,m.request_id FROM loopp_message_context m LEFT JOIN loopp_turns t USING(request_id)
                WHERE m.request_id<>? AND NOT (m.role='user' AND m.source='voice' AND coalesce(t.status,'')='interrupted'
                    AND lower(trim(m.content,' .,!')) IN ('yes','yeah')) ORDER BY m.sequence DESC LIMIT 1) m
            JOIN loopp_turns t ON t.request_id=m.request_id JOIN loopp_dental_offers p ON p.request_id=t.request_id
            WHERE m.role='assistant' AND t.status='completed'`,currentRequestId).toArray()[0];
    }
    messageContext(messages: {role:string;content:string}[]) {
        const records = this.sql.exec<{role:string;content:string;request_id:string;source:string}>("SELECT role,content,request_id,source FROM loopp_message_context ORDER BY sequence DESC LIMIT 40").toArray();
        const output = messages.map(m=>({...m,requestId:undefined as string|undefined,source:undefined as string|undefined}));
        // Align only the exact, atomically saved suffix. Legacy/unmatched turns
        // stay unlinked rather than guessing IDs from duplicate text or order.
        for (let i=0;i<Math.min(records.length,output.length);i++) {
            const m=output[output.length-1-i], r=records[i];
            if(m.role!==r.role||m.content!==r.content)break;
            m.requestId=r.request_id;m.source=r.source;
        }
        return output;
    }
    receipt(id: string) { return this.sql.exec<TurnReceipt>("SELECT * FROM loopp_turns WHERE request_id=?", id).toArray()[0]; }
    reserve(id: string, source: "chat" | "voice", input: string, options: {
        read?: boolean;
    } = { read: true }) {
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id) || !input.trim() || input.length > 1000)
            return { kind: "invalid" as const };
        const text = input.trim();
        const previous = this.receipt(id);
        if (previous)
            return { kind: previous.input === text && previous.source === source ? "duplicate" as const : "conflict" as const, receipt: previous };
        if (this.sql.exec("SELECT request_id FROM loopp_turns WHERE status='pending' LIMIT 1").toArray().length)
            return { kind: "busy" as const };
        if (options.read !== false) {
            const recent = this.sql.exec<{
                at: number;
            }>("SELECT at FROM loopp_rate_events WHERE at>? ORDER BY at", this.now() - 60000).toArray();
            if (recent.length >= PREVIEW_CHECKS_PER_MINUTE)
                return { kind: "rate_limited" as const, retryAfterMs: Math.max(1, recent[recent.length-PREVIEW_CHECKS_PER_MINUTE].at + 60000 - this.now()) };
        }
        const confirmations = this.sql.exec<{ count: number }>("SELECT count(*) AS count FROM loopp_confirmation_turns").toArray()[0].count;
        // A spent AI-turn budget must not strand an already reviewed approval.
        // Legacy rows conservatively count as AI work; confirmation writes remain bounded.
        if (options.read === false ? confirmations >= 32 : this.maximumTurns!==null && this.receipts().length - confirmations >= this.maximumTurns)
            return { kind: "limit" as const };
        this.sql.exec("INSERT INTO loopp_turns VALUES (?,?,?,'pending',NULL,?)", id, source, text, this.now());
        if (options.read === false)
            this.sql.exec("INSERT INTO loopp_confirmation_turns VALUES (?)", id);
        if (options.read !== false)
            this.sql.exec("INSERT OR IGNORE INTO loopp_rate_events VALUES (?,?)", id, this.now());
        return { kind: "accepted" as const, receipt: this.receipt(id) };
    }
    prepare(id: string, result: object) {
        if (this.receipt(id)?.status !== "pending")
            return false;
        this.sql.exec("UPDATE loopp_turns SET prepared=? WHERE request_id=? AND status='pending'", JSON.stringify(result), id);
        return true;
    }
    finish(id: string, status: Exclude<TurnStatus, "pending">, context?: ConversationContext) {
        if (this.receipt(id)?.status !== "pending")
            return false;
        this.sql.exec("UPDATE loopp_turns SET status=? WHERE request_id=? AND status='pending'", status, id);
        if (status === "completed" && context)
            this.sql.exec("UPDATE loopp_conversation_meta SET context=? WHERE id=1", JSON.stringify(context));
        this.bump();
        return true;
    }
    recover() {
        const pending = this.receipts().filter(receipt => receipt.status === "pending");
        for (const receipt of pending)
            this.finish(receipt.request_id, "interrupted");
        return pending.length;
    }
}
export function contextualPolicyQuery(query: string, context: ConversationContext) {
    // Short spoken corrections often omit a pronoun ("just tell me how many
    // days"). Keep those tied to the completed policy turn, without pulling a
    // newly named business problem into the previous topic.
    const shortDuration = /^(?:sorry[,.!]?\s*)?(?:please\s*)?(?:just\s+)?(?:tell me\s+)?how (?:long|many (?:calendar |business )?days)\W*$/i.test(query.trim());
    const original = context.policyReview?.question ?? context.pendingQuestion;
    const previous = original ?? (/\b(that|those|it|again|same|previous)\b/i.test(query) || shortDuration ? context.lastQuery?.slice(0, 2000) : undefined);
    if (!previous)
        return query;
    // An admitted original question is at most 1,000 characters. Do not cut
    // off its trailing conditions when a short spoken clarification arrives.
    return `${query}\nPrevious question: ${previous}\nTopics: ${(context.topics ?? []).join(", ")}`;
}
export function spokenPolicyText(text: string) {
    return text.replace(/\[[^\]\n]+\]\(\/api\/policy-sources\/[^)]+\)/g, "")
        .replace(/^## .+$/gm, "").replace(/\n{2,}/g, "\n").trim();
}
export function sessionConnection<T extends {
    state: unknown;
    send: (...args: any[]) => unknown;
    close: (...args: any[]) => unknown;
}>(connection: T, now = Date.now, expectedKeyId?: string, observe?: (data: unknown) => void): T {
    return new Proxy(connection, {
        get(target, property) {
            if (property === "send")
                return (...args: unknown[]) => {
                    const state = target.state as {
                        expiresAt?: number;
                        sessionKeyId?: string;
                    } | null;
                    const expires = state?.expiresAt ?? 0;
                    if (expires <= now() || (expectedKeyId !== undefined && state?.sessionKeyId !== expectedKeyId)) {
                        target.close(1008, "Session expired");
                        return;
                    }
                    try {
                        observe?.(args[0]);
                    }
                    catch { /* Observation cannot change SDK delivery. */ }
                    return Reflect.apply(target.send, target, args);
                };
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
        }
    });
}
