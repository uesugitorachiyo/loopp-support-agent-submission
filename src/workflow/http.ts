import { DemoWorkflow } from "./store.ts";
export async function workflowHTTP(request: Request, db: D1Database, actor: string) {
    const url = new URL(request.url);
    if (request.method !== "POST" || request.headers.get("Origin") !== url.origin)
        return new Response("Forbidden", { status: 403 });
    const text = await request.text();
    if (text.length > 2048)
        return new Response("Too large", { status: 413 });
    let body: Record<string, unknown>;
    try {
        body = JSON.parse(text);
        if (!body || typeof body !== "object" || Array.isArray(body))
            throw Error();
    }
    catch {
        return new Response("Invalid JSON", { status: 400 });
    }
    if (Object.keys(body).some(key => !["operation", "caseId", "orderReference", "handoff", "proposalId", "requestId", "confirmed"].includes(key)))
        return new Response("Invalid field", { status: 400 });
    const workflow = new DemoWorkflow(db, actor);
    await workflow.initialize();
    let result;
    if (body.operation === "snapshot")
        result = await workflow.snapshot();
    else if (body.operation === "review" && typeof body.caseId === "string" && typeof body.orderReference === "string")
        result = await workflow.review(body.caseId, body.orderReference, body.handoff === true);
    else if (body.operation === "confirm" && typeof body.proposalId === "string" && typeof body.requestId === "string")
        result = await workflow.confirm(body.proposalId, body.requestId, body.confirmed === true, request.signal);
    else
        return new Response("Invalid operation", { status: 400 });
    return Response.json({ ...result, meter: workflow.meter }, { headers: { "Cache-Control": "no-store" } });
}
