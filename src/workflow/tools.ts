import { REFERENCE_PATTERN, validReference } from "./references.ts";
import type { AccountCheck, DemoWorkflow, PolicyCheck, Review } from "./store.ts";
export type WorkflowToolName = "verify_customer_account" | "retrieve_refund_policy" | "prepare_resolution" | "execute_simulated_action";
export type DentalToolName = "verify_patient_context" | "retrieve_policy" | "search_availability" | "prepare_booking" | "confirm_booking" | "get_operation_status" | "get_my_appointments" | "create_escalation_ticket";
export interface ToolEvent {
    type: "tool_event";
    requestId: string;
    chainId: string;
    invocationId: string;
    name: WorkflowToolName | DentalToolName;
    phase: "start" | "completed" | "failed" | "cancelled";
    at: number;
    elapsedMs: number;
    summary: Record<string, string | number | boolean | null>;
    invokedBy: "model" | "guardrail" | "orchestrator" | "user_confirmation";
}
export interface ToolContext {
    requestId: string;
    chainId?: string;
    capability: "review" | "confirmation";
    signal?: AbortSignal;
    emit?: (event: ToolEvent) => void | Promise<void>;
}
type Endpoint<I, O> = {
    inputSchema: object;
    execute: (input: I, invokedBy?: ToolEvent["invokedBy"]) => Promise<O>;
};
const references = { type: "object", properties: { case_id: { type: "string", pattern: REFERENCE_PATTERN }, order_reference: { type: "string", pattern: REFERENCE_PATTERN } }, required: ["case_id", "order_reference"], additionalProperties: false };
// A finite typed tool registry, called by the custom state machine. Each endpoint
// performs its own operation; events wrap execution rather than relabel audit rows.
// Only the authenticated UI controller receives the confirmation capability.
export function createWorkflowTools(workflow: DemoWorkflow, context: ToolContext) {
    const chainId = context.chainId ?? crypto.randomUUID(), events: ToolEvent[] = [];
    let account: Readonly<AccountCheck> | undefined, policy: Readonly<PolicyCheck> | undefined;
    let stage: "new" | "account" | "policy" | "proposal" = "new";
    async function invoke<T>(name: WorkflowToolName, input: Record<string, string | number | boolean | null>, operation: () => Promise<T>, summarize: (output: T) => Record<string, string | number | boolean | null>, invokedBy: ToolEvent["invokedBy"] = context.capability === "confirmation" ? "user_confirmation" : "model") {
        const invocationId = crypto.randomUUID(), start = performance.now();
        async function emit(phase: ToolEvent["phase"], summary: ToolEvent["summary"]) {
            const event: ToolEvent = { type: "tool_event", requestId: context.requestId, chainId, invocationId, name, phase, at: Date.now(), elapsedMs: performance.now() - start, summary, invokedBy };
            events.push(event);
            // Observation delivery cannot roll back a committed simulated action or
            // turn its verified receipt into an invented failure. Keep the event for
            // reconciliation even when a browser disconnects.
            try {
                await context.emit?.(event);
            }
            catch { /* Retained in events. */ }
        }
        await emit("start", input);
        try {
            if (context.signal?.aborted)
                throw new DOMException("Interrupted", "AbortError");
            const output = await operation();
            await emit("completed", summarize(output));
            return output;
        }
        catch (error) {
            await emit(context.signal?.aborted ? "cancelled" : "failed", { code: "tool_failed_or_cancelled", reconcileBeforeRetry: name === "execute_simulated_action" });
            throw error;
        }
    }
    const verify_customer_account: Endpoint<{
        case_id: string;
        order_reference: string;
    }, Readonly<AccountCheck>> = {
        inputSchema: references,
        execute: args => invoke("verify_customer_account", { caseId: args.case_id, orderReference: args.order_reference }, async () => {
            if (stage !== "new" || !validReference(args.case_id) || !validReference(args.order_reference))
                throw Error("Invalid tool order or references");
            account = await workflow.verifyCustomerAccount(args.case_id, args.order_reference);
            stage = "account";
            return account;
        }, result => ({ status: result.status, identityVerified: result.record?.verified === 1, tier: result.tier, contractStatus: result.contractStatus }))
    };
    const retrieve_refund_policy: Endpoint<Record<string, never>, Readonly<PolicyCheck>> = {
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: (_args, invokedBy) => invoke("retrieve_refund_policy", {}, async () => {
            if (stage !== "account" || !account?.record)
                throw Error("Account tool prerequisite missing");
            policy = await workflow.retrieveRefundPolicy(account);
            stage = "policy";
            return policy;
        }, result => ({ supported: result.supported, version: result.policy?.version ?? null, sourceHash: result.policy?.source_hash ?? null, reportWindowDays: result.days }), invokedBy)
    };
    const prepare_resolution: Endpoint<{
        human_review: boolean;
    }, Review> = {
        inputSchema: { type: "object", properties: { human_review: { type: "boolean" } }, required: ["human_review"], additionalProperties: false },
        execute: (args, invokedBy) => invoke("prepare_resolution", { humanReview: args.human_review }, async () => {
            if (context.capability !== "review" || stage !== "policy" || !account || !policy || typeof args.human_review !== "boolean")
                throw Error("Policy tool prerequisite missing");
            const result = await workflow.prepareReviewedProposal(account, policy, args.human_review);
            stage = "proposal";
            return result;
        }, result => ({ status: result.status, proposalId: result.proposal?.id ?? null, kind: result.proposal?.kind ?? null, caseId: result.caseId ?? null }), invokedBy)
    };
    const execute_simulated_action: Endpoint<{
        proposalId: string;
        requestId: string;
        confirmed: boolean;
    }, Review> = {
        inputSchema: { type: "object", properties: { proposalId: { type: "string" }, requestId: { type: "string" }, confirmed: { const: true } }, required: ["proposalId", "requestId", "confirmed"], additionalProperties: false },
        execute: args => invoke("execute_simulated_action", { proposalId: args.proposalId, confirmed: args.confirmed }, async () => {
            if (context.capability !== "confirmation" || args.requestId !== context.requestId)
                throw Error("Independent explicit UI approval required");
            return workflow.confirm(args.proposalId, args.requestId, args.confirmed, context.signal);
        }, result => ({ status: result.status, receiptId: result.receipt?.receipt_id ?? null, kind: result.receipt?.kind ?? null }))
    };
    return { chainId, events, verify_customer_account, retrieve_refund_policy, prepare_resolution, execute_simulated_action };
}
