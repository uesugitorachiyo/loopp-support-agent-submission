// Explicit offline integration entry. No AI/Vectorize binding or provider key.
// Uses the pinned official voice lifecycle with synthetic STT events/TTS bytes.
import handler, { MyVoiceAgent as ProductionAgent } from "../src/server.ts";
import type { Connection } from "agents";
import type { TranscriberSessionOptions } from "agents/voice";
import { installWorkflowFixture } from "./helpers/workflow-setup.ts";
import { extractReferences } from "../src/workflow/references.ts";
import { DailyAIBudget } from "../src/ai-budget.ts";

export class MyVoiceAgent extends ProductionAgent {
    private sessions = new Map<string, TranscriberSessionOptions>();
    private sourceGate?: () => void;
    private modelGate?: () => void;
    private holdSource = false;
    private sourceReads = 0;
    private holdModel = false;
    private delayNextModel=false;
    private depleteNextVoiceReply = false;
    private counts = { starts: 0, closes: 0, feeds: 0, model: 0, tts: 0, historyWithChat: false, historyWithVoice: false };
    constructor(ctx: DurableObjectState, env: never) {
        super(ctx, { ...(env as object), AI: {
            async run() { throw Error("Unexpected upstream dispatch from offline voice fixture"); }
        } } as never);
        const meteredTts = this.tts;
        this.tts = { synthesize: async (text, signal) => {
            if (!this.depleteNextVoiceReply) return this.fixedAudio(signal);
            this.depleteNextVoiceReply = false;
            const budget = new DailyAIBudget(this.env.POLICY_DB, this.env);
            const snapshot = await budget.snapshot();
            const spend = snapshot.remainingReservationNeurons - 131;
            if (spend > 0) await budget.reserve(spend);
            return meteredTts.synthesize(text, signal);
        } };
        const receive = this.onMessage.bind(this);
        this.onMessage = (connection, message) => {
            if (typeof message === "string") {
                let value; try { value = JSON.parse(message); } catch { }
                if (value?.type?.startsWith("test_recovery_")) {
                    const state = connection.state as { actorId?: string; expiresAt?: number; sessionKeyId?: string } | null;
                    if ((state?.expiresAt ?? 0) <= Date.now() || state?.sessionKeyId !== this.env.SESSION_KEY_ID) return;
                    if (value.type === "test_recovery_speech" && typeof value.text === "string" && value.text.length <= 1000) {
                        const session = this.sessions.get(connection.id);
                        session?.onSpeechStart?.(); session?.onInterim?.(value.text); session?.onUtterance?.(value.text);
                    }
                    if (value.type === "test_recovery_release_source") this.sourceGate?.();
                    if(value.type==="test_recovery_delay_next_model"){this.delayNextModel=true;connection.send(JSON.stringify({type:"test_recovery_delay_ready"}));}
                    if (value.type === "test_recovery_release_model") { this.holdModel = false; this.modelGate?.(); }
                    if (value.type === "test_recovery_stats") connection.send(JSON.stringify({ type: "test_recovery_stats", ...this.counts, liveSessions: this.sessions.size }));
                    if (value.type === "test_recovery_deplete_voice_reply") {
                        this.depleteNextVoiceReply = true;
                        connection.send(JSON.stringify({ type: "test_recovery_deplete_voice_reply_ready" }));
                    }
                    if (value.type === "test_recovery_budget_fill") {
                        const budget = new DailyAIBudget(this.env.POLICY_DB, this.env);
                        return budget.snapshot().then(async status => {
                            const target = Number.isSafeInteger(value.target) ? Math.min(status.limitNeurons, value.target) : status.limitNeurons;
                            const delta = target - status.baselineNeurons - status.reservedNeurons;
                            if (delta > 0) await budget.reserve(delta);
                            connection.send(JSON.stringify({ type: "test_recovery_budget_filled" }));
                        });
                    }
                    if (value.type === "test_recovery_setup_workflow" && state?.actorId && this.env.DEMO_WORKFLOW_ENABLED === "local-only") {
                        return installWorkflowFixture(this.env.POLICY_DB!, state.actorId).then(() => connection.send(JSON.stringify({ type: "test_recovery_workflow_ready" })));
                    }
                    return;
                }
            }
            return receive(connection, message);
        };
    }
    createTranscriber(connection: Connection) {
        return { createSession: (options: TranscriberSessionOptions = {}) => {
            this.sessions.set(connection.id, options); this.counts.starts++;
            return { feed: (_chunk: ArrayBuffer) => { this.counts.feeds++; }, close: () => { this.sessions.delete(connection.id); this.counts.closes++; } };
        } };
    }
    private async fixedAudio(signal?: AbortSignal) {
        if (signal?.aborted) return null;
        this.counts.tts++;
        // A valid short silent WAV is a decoder fixture, not synthesized speech.
        const samples = 2400, buffer = new ArrayBuffer(44 + samples * 2), view = new DataView(buffer);
        const label = (at: number, text: string) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
        label(0, "RIFF"); view.setUint32(4, buffer.byteLength - 8, true); label(8, "WAVE"); label(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 24000, true); view.setUint32(28, 48000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); label(36, "data"); view.setUint32(40, samples * 2, true);
        return buffer;
    }
    protected simulatedProvider() { return true; }
    protected policySearchMode() { return "keyword" as const; }
    protected policyDatabase(): D1Database {
        const db = super.policyDatabase();
        const wrap = (statement: D1PreparedStatement, sql: string, args: unknown[]): D1PreparedStatement => new Proxy(statement, { get: (stmt, key) => {
            if (key === "bind") return (...values: unknown[]) => wrap(stmt.bind(...values), sql, values);
            if (key === "first") return async (...values: unknown[]) => {
                if (this.holdSource && sql.includes("document_id AS id") && args[0] === "subscription" && ++this.sourceReads === 2) {
                    this.holdSource = false;
                    for (const connection of this.getConnections()) connection.send(JSON.stringify({ type: "test_recovery_source_waiting" }));
                    await new Promise<void>(resolve => { this.sourceGate = resolve; });
                }
                return Reflect.apply(stmt.first, stmt, values);
            };
            const value = Reflect.get(stmt, key, stmt); return typeof value === "function" ? value.bind(stmt) : value;
        } });
        return new Proxy(db, { get: (target, key) => {
            if (key === "prepare") return (sql: string) => wrap(db.prepare(sql), sql, []);
            const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value;
        } });
    }
    protected providerBinding(): Ai {
        return { run: async (_model: string, input: any) => {
            this.counts.model++;
            if(this.delayNextModel){this.delayNextModel=false;await new Promise<void>(resolve=>{this.modelGate=resolve;});}
            const userText = input.messages.find((m: any) => m.role === "user").content;
            const name = input.tools?.[0]?.function?.name ?? input.tools?.[0]?.name;
            if (name) {
                const references = extractReferences(userText);
                const args = name === "verify_customer_account" ? { case_id: references?.caseId, order_reference: references?.orderReference, human_review: false } : name === "prepare_resolution" ? { human_review: false } : {};
                return { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: crypto.randomUUID(), type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
            }
            const request = JSON.parse(userText);
            const old = /trial and export/i.test(request.question), correction = /annual trial subscription/i.test(request.question);
            if (old) { this.holdSource = true; this.holdModel = true; this.sourceReads = 0; this.counts.historyWithChat = request.history?.some((m: any) => m.content.includes("60 days")) ?? false; }
            if (/how many days.*again/i.test(request.question)) this.counts.historyWithVoice = request.history?.some((m: any) => m.content.includes("14 calendar days")) ?? false;
            if (correction && this.holdModel) {
                for (const connection of this.getConnections()) connection.send(JSON.stringify({ type: "test_recovery_model_waiting" }));
                await new Promise<void>(resolve => { this.modelGate = resolve; });
            }
            const cancellation = /\bcancel\b/i.test(request.question) && !/\bexport\b/i.test(request.question);
            const headings = /lunar|insurance/i.test(request.question) ? [] : old ? ["Annual trial refunds", "Data export"] : correction || /how many days.*again/i.test(request.question) ? ["Annual trial refunds"] : cancellation ? ["Cancellation"] : ["Data export"];
            const indices = headings.map(heading => request.candidates.findIndex((c: any) => c.heading === heading)).filter((i: number) => i >= 0);
            return { choices: [{ message: { role: "assistant", content: JSON.stringify({ sources: indices }) }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
        } } as unknown as Ai;
    }
}
export default handler;
