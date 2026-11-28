import { installWorkflowFixture } from "./helpers/workflow-setup.ts";
// Explicit test entry only. Production wrangler.jsonc never imports this module.
// All provider outcomes are simulated; D1 is configured as local SQLite.
import handler, { MyVoiceAgent as ProductionAgent } from "../src/server.ts";
import type { Connection } from "agents";
const MODES = ["normal", "timeout", "provider_rate_limit", "tool_failure", "action_unknown"] as const;
type Mode = typeof MODES[number];
export class MyVoiceAgent extends ProductionAgent {
    private validationMode: Mode = "normal";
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
                if (value?.type === "validation_set") {
                    const state = connection.state as {
                        actorId?: string;
                        expiresAt?: number;
                        sessionKeyId?: string;
                    } | null;
                    if (!state?.actorId || (state.expiresAt ?? 0) <= Date.now() || state.sessionKeyId !== this.env.SESSION_KEY_ID)
                        return;
                    if (MODES.includes(value.mode) && !this.ctx.storage.sql.exec("SELECT request_id FROM loopp_turns WHERE status='pending' LIMIT 1").toArray().length) {
                        return installWorkflowFixture(this.env.POLICY_DB!, state.actorId).then(() => { this.validationMode = value.mode; connection.send(JSON.stringify({ type: "validation_ready", mode: this.validationMode, simulated: true })); });
                    }
                    return;
                }
            }
            return receive(connection, message);
        };
    }
    protected simulatedProvider() { return true; }
    protected providerBinding(): Ai {
        return { run: async (_model: string, input: {
                tools?: {
                    function?: {
                        name: string;
                    };
                    name?: string;
                }[];
                messages?: unknown[];
            }) => {
                if (this.validationMode === "timeout")
                    throw new DOMException("Simulated timeout", "TimeoutError");
                if (this.validationMode === "provider_rate_limit") {
                    const error = new Error("Simulated provider limit") as Error & {
                        statusCode: number;
                    };
                    error.statusCode = 429;
                    throw error;
                }
                const name = input.tools?.[0]?.function?.name ?? input.tools?.[0]?.name;
                const args = name === "verify_customer_account" ? { case_id: "LP-1042", order_reference: "ORD-2042", human_review: false } : name === "prepare_resolution" ? { human_review: false } : {};
                return { choices: [{ message: { role: "assistant", content: name ? null : '{"sources":[0]}', ...(name ? { tool_calls: [{ id: crypto.randomUUID(), type: "function", function: { name, arguments: JSON.stringify(args) } }] } : {}) }, finish_reason: name ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } };
            } } as unknown as Ai;
    }
    protected async workflow(connection: Connection) { const service = await super.workflow(connection); if (service && this.validationMode === "tool_failure")
        service.retrieveRefundPolicy = async () => { throw Error("Simulated D1 read failure"); }; if (service && this.validationMode === "action_unknown")
        service.confirm = async () => { throw Error("Simulated ambiguous action dispatch"); }; return service; }
}
export default handler;
