import { digest, isEffective, normalizeSource, cite, type PolicyChunk } from "./chunks.ts";
import { readCurrentSource, searchPolicies, newMeter, type PolicyBindings } from "./store.ts";
import { boundedRead } from "../recovery.ts";
import type { ConversationContext } from "../conversation.ts";
import type { KnowledgeChecks } from "./handoff.ts";
export interface PolicySelection {
    answer: string;
    kind: "answer" | "clarification" | "unresolved";
    selected: PolicyChunk[];
    options?: PolicyChunk[];
    candidates: PolicyChunk[];
    retrievalQuery: string;
}
export async function verifyPolicySource(db: D1Database, chunk: PolicyChunk, signal: AbortSignal, deadline = Date.now() + 20000) {
    return boundedRead(async (current) => {
        const day = new Date().toISOString().slice(0, 10), d = await readCurrentSource(db, chunk.documentId, chunk.version, day);
        if (current.aborted)
            throw current.reason;
        const body = d ? normalizeSource(d.body) : "";
        if (current.aborted)
            throw current.reason;
        if (!d || !isEffective(d, day) || d.title !== chunk.title || d.sourceHash !== chunk.sourceHash || await digest(body) !== chunk.sourceHash || body.slice(chunk.start, chunk.end) !== chunk.text)
            throw Object.assign(new Error("The selected policy source changed or could not be verified"), { name: "PolicyEvidenceChanged" });
        return chunk;
    }, signal, Math.max(1, deadline - Date.now()));
}
// The model selects sources first. Each content record is then read/verified
// against D1 before delivery. Never stream model-authored normative claims,
// an unvalidated JSON prefix, or a fabricated typewriter animation.
export async function* streamPolicySources(db: D1Database, selected: PolicyChunk[], signal: AbortSignal, options: {
    deadline?: number;
    verify?: typeof verifyPolicySource;
    verified?: (chunk: PolicyChunk) => void;
} = {}) {
    const verify = options.verify ?? verifyPolicySource;
    for (let i = 0; i < selected.length; i++) {
        if (signal.aborted)
            throw signal.reason ?? new DOMException("Interrupted", "AbortError");
        const chunk = await verify(db, selected[i], signal, options.deadline);
        if (signal.aborted)
            throw signal.reason ?? new DOMException("Interrupted", "AbortError");
        options.verified?.(chunk);
        yield (i === 0 ? "According to the current fictional policy:\n\n" : "\n\n") + chunk.text + "\n" + cite(chunk);
    }
}
export async function checkInsufficientKnowledge(env: PolicyBindings, result: PolicySelection, signal: AbortSignal, deadline = Date.now() + 20000): Promise<KnowledgeChecks> {
    const secondary = await boundedRead(() => searchPolicies(env, result.retrievalQuery, "keyword", new Date().toISOString().slice(0, 10), newMeter()), signal, Math.max(1, deadline - Date.now()));
    const candidates = [...new Map([...result.candidates, ...secondary].map(c => [c.id, c])).values()].slice(0, 6);
    let verifiedCount = 0;
    for (const chunk of candidates) {
        try {
            await verifyPolicySource(env.POLICY_DB, chunk, signal, deadline);
            verifiedCount++;
        }
        catch (error) {
            if (signal.aborted || (error as Error).name !== "PolicyEvidenceChanged")
                throw error;
        }
    }
    return { strategy: "primary retrieval + independent keyword lookup + current-source integrity checks; no supported model selection", candidateCount: candidates.length, verifiedCount, rejectedCount: candidates.length - verifiedCount };
}
export function policyDecision(result: PolicySelection, state: ConversationContext, input: string) {
    // A fresh excerpt about the clarified topic cannot silently answer a
    // guarantee that was already classified as unsupported. Enforce this again
    // at the delivery boundary, even if an adapter returns a source selection.
    const unsupportedEpisode = !!state.policyReview && state.policyReview.reason !== "ambiguity";
    if (result.kind === "answer" && !unsupportedEpisode)
        return { kind: "answer" as const, answer: result.answer, nextContext: { lastQuery: result.retrievalQuery, topics: result.selected.map(c => c.heading), lastSources: result.selected } satisfies ConversationContext };
    if (state.policyReview)
        return { kind: "escalation" as const, answer: "I couldn’t verify this request. You can keep asking questions here, or open the review to request demo human help for this one. No ticket has been queued and no real person has been contacted.", nextContext: { lastQuery: result.retrievalQuery } satisfies ConversationContext, episode: state.policyReview };
    const episode = { id: crypto.randomUUID(), question: input, reason: result.kind === "clarification" ? "ambiguity" as const : "insufficient_support" as const };
    return { kind: "clarification" as const, answer: result.kind === "clarification" ? result.answer : "I could not establish an answer from the current policies. Which product or policy does this concern, and what specific detail should I check? Please avoid personal or payment information.", nextContext: { ...state, pendingQuestion: input, topics: result.options?.map(c => c.heading) ?? [], policyReview: episode } satisfies ConversationContext };
}
