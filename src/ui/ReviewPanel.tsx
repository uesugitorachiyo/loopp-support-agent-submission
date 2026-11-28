import { formatMinorAmount } from "../workflow/store.ts";
import { ConversationSession, type ConversationState } from "./conversation-session.ts";
import { SourceText } from "./SourceText.tsx";
export const toolLabel: Record<string, string> = {
  verify_patient_context: "Checking patient eligibility and plan",
  retrieve_policy: "Verifying the applicable clinic policy",
  search_availability: "Checking the clinic schedule",
  prepare_booking: "Preparing your appointment details",
  confirm_booking: "Saving the confirmed appointment",
  get_operation_status: "Checking the saved booking result",
  get_my_appointments: "Reading your appointments",
  create_escalation_ticket: "Recording a simulated staff review",
  verify_customer_account: "Verifying account and contract", retrieve_refund_policy: "Checking the current billing policy", prepare_resolution: "Preparing a reviewed resolution", execute_simulated_action: "Recording the confirmed simulated action" };
export function ReviewPanel({ state, session, busy, onConfirm }: { state: ConversationState; session: ConversationSession; busy: boolean; onConfirm?:(id:string,kind:"workflow"|"knowledge")=>void }) {
  return <>
    <section id="workflow" aria-label="Review simulated actions" hidden={!state.proposals.length && !state.receipts.length}>
      <h3>Review before taking action</h3><p className="scope">Fictional records only. No money moves and no person is contacted.</p>
      <div id="action-cards">{state.proposals.map(proposal => {
        const receipt = state.receipts.find(item => item.proposal_id === proposal.id);
        const relatedReceipt = proposal.kind === "refund" ? state.receipts.find(item => item.kind === "refund" && item.target_charge === proposal.target_charge) : undefined;
        const blocked = session.actionNeedsReconciliation(proposal.id);
        return <article className="action-card" key={proposal.id}>
          <p>{proposal.kind === "refund" ? `${proposal.case_id}, order ${proposal.order_ref}: simulated refund ${proposal.currency} ${formatMinorAmount(proposal.amount, proposal.currency_exponent)}. Duplicate charge ${proposal.target_charge}.` : `${proposal.case_id}, order ${proposal.order_ref}: demo human review. Reason: ${proposal.reason.replaceAll("_", " ")}.`}</p>
          <SourceText text={proposal.policy_url ? `[${proposal.policy_title} v${proposal.policy_version}](${proposal.policy_url})` : proposal.policy_text}/>
          <p>{receipt ? `Saved ${receipt.kind === "refund" ? "simulated refund receipt" : "demo ticket"}: ${receipt.receipt_id}` : blocked ? "The previous action outcome is not verified. Check saved receipts in Conversation activity before another approval." : proposal.status !== "pending" ? "These details changed. Request a fresh review before approving." : relatedReceipt ? "This charge already has a saved receipt from another approved proposal. No second refund is needed." : "Awaiting your explicit confirmation. End an active call before confirming."}</p>
          <button disabled={!!receipt || !!relatedReceipt || proposal.status !== "pending" || !state.connected || busy || state.calling || proposal.expires_at <= Date.now() || session.actionNeedsReconciliation(proposal.id)} onClick={() => onConfirm?onConfirm(proposal.id,"workflow"):session.confirm(proposal.id)}>{proposal.kind === "refund" ? "Confirm simulated refund" : "Request demo human review"}</button>
        </article>;
      })}</div>
    </section>
    {!!state.knowledgeReviews.length && <section id="knowledge-review" aria-label="Human review of unanswered questions"><h3>Human review</h3><p className="scope">A demo ticket stores this question and verification summary only. No real person is contacted.</p>{state.knowledgeReviews.map(review => <article className="action-card" key={review.id}>
      <p><strong>Original question:</strong> {review.question}</p>{review.followup&&<p><strong>Added detail:</strong> {review.followup}</p>}<p>{review.reason.startsWith("read_failure_")?"Automated verification did not finish. No new supported result has been confirmed.":"We checked the current policies and your added detail but could not establish an answer."}</p>
      <details><summary>Review checks</summary><p>{review.checks.verifiedCount} current source passages verified; {review.checks.candidateCount} candidates checked. These counts are not a confidence probability.</p></details>
      <p>{review.status === "queued" ? "Saved demo human-review ticket: " + review.ticketId : session.actionNeedsReconciliation(review.id) ? "Ticket outcome unverified. Refresh saved status in Conversation activity before another submission." : "Awaiting your explicit confirmation. End a voice call before confirming."}</p>
      <button disabled={review.status !== "pending" || !state.connected || busy || state.calling || review.expiresAt <= Date.now() || session.actionNeedsReconciliation(review.id)} onClick={() => onConfirm?onConfirm(review.id,"knowledge"):session.confirmKnowledge(review.id)}>Request demo human review</button>
    </article>)}</section>}
    {!state.proposals.length && !state.receipts.length && !state.knowledgeReviews.length && <p>No action is waiting for review.</p>}
  </>;
}
