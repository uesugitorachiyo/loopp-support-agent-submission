import type { PolicyDocument } from "./chunks.ts";
import { ingestPolicies, newMeter, readSource, searchPolicies, type PolicyBindings } from "./store.ts";
import { answerPolicy } from "./answer.ts";
import { installedPolicyRules, validateDentalSnapshot } from "../dental/policy.ts";
type Env = PolicyBindings & {
    DENTAL_BOOKING_ENABLED?: string;
    TEST_ACCESS_KEY: string;
    POLICY_ADMIN_ENABLED?: string;
};
let answerRequests = 0;
export async function policyHTTP(request: Request, env: Env) {
    const url = new URL(request.url);
    const day = new Date().toISOString().slice(0, 10);
    const headers = { "Cache-Control": "no-store" };
    if (url.pathname === "/api/policies/answer")
        return new Response("Use the authorized conversation WebSocket so answers and clarifications share its history.", { status: 410 });
    if (request.method === "POST" && request.headers.get("Origin") !== url.origin)
        return new Response("Forbidden", { status: 403 });
    if (url.pathname === "/api/policies/ingest" && request.method === "POST") {
        // No hosted administrative ingestion endpoint is enabled by this prototype.
        if (env.POLICY_ADMIN_ENABLED !== "local-only" || !["localhost", "127.0.0.1"].includes(url.hostname)
            || request.headers.get("X-Loopp-Test-Key") !== env.TEST_ACCESS_KEY)
            return new Response("Forbidden", { status: 403 });
        if (Number(request.headers.get("Content-Length") ?? 0) > 524288)
            return new Response("Too large", { status: 413 });
        const text = await request.text();
        if (text.length > 524288)
            return new Response("Too large", { status: 413 });
        let documents: PolicyDocument[];
        try {
            const body = JSON.parse(text);
            documents = body?.documents;
            if (!Array.isArray(documents) || !documents.length || documents.length > 64 || documents.some(d => !d || typeof d !== "object" || typeof d.id !== "string" || typeof d.version !== "string" || typeof d.title !== "string" || !d.title.trim() || d.title.length > 160 || typeof d.effectiveFrom !== "string" || d.effectiveTo !== null && typeof d.effectiveTo !== "string" || typeof d.body !== "string" || d.body.length > 32000))
                throw Error();
        }
        catch {
            return new Response("An explicit complete policy snapshot is required", { status: 400 });
        }
        if (env.DENTAL_BOOKING_ENABLED === "true") {
            try { await validateDentalSnapshot(documents, await installedPolicyRules(env.POLICY_DB)); }
            catch { return new Response("A complete approved dental snapshot is required", { status: 400 }); }
        }
        return Response.json(await ingestPolicies(env, documents, day, newMeter()), { headers });
    }
    if (url.pathname === "/api/policies/index-status" && request.method === "GET") {
        return Response.json(env.POLICY_INDEX ? await env.POLICY_INDEX.describe() : { configured: false }, { headers });
    }
    const source = /^\/api\/policy-sources\/([A-Za-z0-9-]+)\/([a-z0-9.-]+)$/.exec(url.pathname);
    if (source && request.method === "GET") {
        const document = await readSource(env.POLICY_DB, source[1], source[2]);
        if (!document)
            return new Response("Source not found", { status: 404 });
        if (request.headers.get("Accept")?.includes("text/html")) {
            const source = document;
            const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
            const status = source.effectiveFrom <= day && (!source.effectiveTo || day < source.effectiveTo) ? "Current" : "Archived / not currently effective";
            const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>${escape(source.title)} v${escape(source.version)}</title><style>body{font:16px system-ui;max-width:960px;margin:40px auto;padding:0 24px;color:#18302d}li{white-space:pre-wrap;padding:4px 12px;font:14px ui-monospace,monospace;line-height:1.6}li:target{background:#e6f1e8}</style><h1>${escape(source.title)} v${escape(source.version)}</h1><p>${status} · Effective from ${escape(source.effectiveFrom)}${source.effectiveTo ? " until " + escape(source.effectiveTo) + " (exclusive)" : ""}</p><p>Fictional demonstration policy · Source SHA-256: ${escape(source.sourceHash)}</p><ol>${source.body.split("\n").map((line, index) => `<li id="L${index + 1}">${escape(line) || " "}</li>`).join("")}</ol></html>`;
            return new Response(html, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" } });
        }
        return Response.json(document, { headers });
    }
    if (["/api/policies/search", "/api/policies/answer"].includes(url.pathname) && request.method === "POST") {
        if (Number(request.headers.get("Content-Length") ?? 0) > 4096)
            return new Response("Too large", { status: 413 });
        const body = await request.text();
        if (body.length > 4096)
            return new Response("Too large", { status: 413 });
        let parsed: {
            query?: unknown;
            mode?: unknown;
        };
        try {
            parsed = JSON.parse(body);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
                return new Response("Invalid JSON object", { status: 400 });
        }
        catch {
            return new Response("Invalid JSON", { status: 400 });
        }
        if (typeof parsed.query !== "string" || !parsed.query.trim() || parsed.query.length > 1000 || ![undefined, "keyword", "vector"].includes(parsed.mode as string))
            return new Response("Invalid query", { status: 400 });
        const mode = parsed.mode === "keyword" ? "keyword" : "vector";
        if (url.pathname.endsWith("/search")) {
            const meter = newMeter();
            const started = performance.now();
            return Response.json({ candidates: await searchPolicies(env, parsed.query, mode, day, meter), elapsedMs: performance.now() - started, meter }, { headers });
        }
        if (answerRequests >= 16)
            return new Response("Local preview answer limit reached", { status: 429 });
        answerRequests++;
        return Response.json(await answerPolicy(env, parsed.query, mode, request.signal), { headers });
    }
    return new Response("Not found", { status: 404 });
}
