// Local-only verification entry; not part of the production build.
import handler, { MyVoiceAgent as ProductionAgent } from "../src/server.ts";
import { session } from "../src/auth.ts";
import { installWorkflowFixture } from "./helpers/workflow-setup.ts";
import { extractReferences } from "../src/workflow/references.ts";
export class MyVoiceAgent extends ProductionAgent {
    protected simulatedProvider() { return true; }
    protected providerBinding(): Ai {
        return { run: async (_model: string, input: any) => {
                const name = input.tools?.[0]?.function?.name ?? input.tools?.[0]?.name;
                const text = input.messages?.filter((m: any) => m.role === "user").map((m: any) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join(" ") ?? "";
                const refs = extractReferences(text);
                const args = name === "verify_customer_account" ? { case_id: refs?.caseId, order_reference: refs?.orderReference, human_review: false } : name === "prepare_resolution" ? { human_review: false } : {};
                return { choices: [{ message: { role: "assistant", content: name ? null : '{"sources":[0]}', ...(name ? { tool_calls: [{ id: crypto.randomUUID(), type: "function", function: { name, arguments: JSON.stringify(args) } }] } : {}) }, finish_reason: name ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
            } } as unknown as Ai;
    }
}
export default { async fetch(request: Request, env: any, ctx: any) {
        const url = new URL(request.url);
        if (url.pathname === "/api/portability-setup") {
            if (url.hostname !== "127.0.0.1" || request.method !== "POST" || request.headers.get("Origin") !== url.origin || request.headers.get("X-Loopp-Test-Key") !== env.TEST_ACCESS_KEY)
                return new Response("Forbidden", { status: 403 });
            const actor = await session(request, env.SESSION_SIGNING_KEY);
            if (!actor)
                return new Response("Unauthorized", { status: 401 });
            const fixture = await request.json();
            const result = await installWorkflowFixture(env.POLICY_DB, actor, Date.now, fixture as any);
            return Response.json({ documents: result.documents });
        }
        return handler.fetch(request, env);
    } };
