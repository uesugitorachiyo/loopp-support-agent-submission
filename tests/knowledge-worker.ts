// Explicit local-only policy/stream test entry. Never imported by production.
import handler, { MyVoiceAgent as ProductionAgent } from "../src/server.ts";
export class MyVoiceAgent extends ProductionAgent {
    private hold = false;
    private release?: () => void;
    constructor(ctx: DurableObjectState, env: never) {
        super(ctx, env);
        const receive = this.onMessage.bind(this);
        this.onMessage = (connection, message) => {
            if (typeof message === "string") {
                let value;
                try {
                    value = JSON.parse(message);
                }
                catch { }
                if (value?.type === "test_source_gate") {
                    const state = connection.state as {
                        expiresAt?: number;
                        sessionKeyId?: string;
                    } | null;
                    if ((state?.expiresAt ?? 0) <= Date.now() || state?.sessionKeyId !== this.env.SESSION_KEY_ID)
                        return;
                    this.hold = value.hold === true;
                    if (!this.hold) {
                        this.release?.();
                        this.release = undefined;
                    }
                    connection.send(JSON.stringify({ type: "source_gate_ready", hold: this.hold }));
                    return;
                }
            }
            return receive(connection, message);
        };
    }
    protected simulatedProvider() { return true; }
    protected policySearchMode() { return "keyword" as const; }
    protected policyDatabase(): D1Database {
        const db = super.policyDatabase(), self = this;
        const wrap = (statement: D1PreparedStatement, sql: string, args: unknown[]): D1PreparedStatement => new Proxy(statement, { get(stmt, key) {
                if (key === "bind")
                    return (...values: unknown[]) => wrap(stmt.bind(...values), sql, values);
                if (key === "first")
                    return async (...values: unknown[]) => { if (sql.includes("document_id AS id") && args[0] === "exports" && self.hold)
                        await new Promise<void>(resolve => { self.release = resolve; }); return Reflect.apply(stmt.first, stmt, values); };
                const value = Reflect.get(stmt, key, stmt);
                return typeof value === "function" ? value.bind(stmt) : value;
            } });
        return new Proxy(db, { get(target, key) { if (key === "prepare")
                return (sql: string) => wrap(db.prepare(sql), sql, []); const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; } });
    }
    protected providerBinding(): Ai {
        return { run: async (_model: string, input: any) => {
                const user = input.messages?.find((m: any) => m.role === "user")?.content;
                const request = JSON.parse(typeof user === "string" ? user : "{}");
                const answer = /lunar|quantum|cargo/i.test(request.question ?? "") ? { sources: [] } : { sources: ["Trial refunds", "Data export"].map(heading => request.candidates.findIndex((c: any) => c.heading === heading)).filter(index => index >= 0) };
                return { choices: [{ message: { role: "assistant", content: JSON.stringify(answer) }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
            } } as unknown as Ai;
    }
}
export default handler;
