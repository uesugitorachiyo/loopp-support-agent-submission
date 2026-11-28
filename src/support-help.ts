// Public interaction guidance, not policy knowledge or business-action authority.
// Match only a complete help/greeting utterance; mixed business instructions
// continue through the existing retrieval/tool/confirmation guards.
import type { ConversationContext, TurnReceipt } from "./conversation.ts";
import { localHelpIntent } from "./localized-input.ts";

export interface HelpOptions { workflowEnabled: boolean; voice?: boolean }
export function supportHelp(query: string, options: HelpOptions) {
  const text=query.normalize("NFKC").trim().replace(/[’]/g,"'").replace(/\s+/g," ");
  const intent=text.replace(/^(?:no[.,!]?\s+){1,3}/i,"")
    .replace(/^(?:i'm just asking|i am just asking)[,:]?\s+/i,"")
    .replace(/^(?:hi|hello|hey)[,.!]?[ ]+(?=what|how|can|are|is)/i,"")
    .replace(/\b(what|how)(?:\s+\1\b)+/gi,"$1");
  const capabilities=/^(?:what (?:can|could) you (?:answer|do(?: (?:with (?:this|it|this app|this assistant)|for me))?|tell(?: me)?|help(?: me)? with)|what (?:can|could) i (?:ask(?: you)?(?: about)?|do(?: (?:here|with (?:this|it)))?)|what (?:questions|topics) can (?:i ask(?: you)?|you answer)|how (?:can you help(?: me)?|(?:do|can) i use (?:this|it|this app|this assistant)|does (?:this|this app|this assistant) work)|(?:show|tell) me (?:what you can (?:do|answer)|how to use (?:this|it))|help(?: me)?|what is this|what are you able to do)[?.!\u3002\uFF1F]*$/i.test(intent);
  const greeting=/^(?:hi|hello|hey|good (?:morning|afternoon|evening))[?.!\u3002\uFF1F]*$/i.test(intent);
  const connection=/^(?:can you hear me|are you (?:there|listening)|is this working|can you read (?:this|my message)|why (?:aren't you|are you not) responding)[?.!\u3002\uFF1F]*$/i.test(intent);
  const kind=connection?"connection_check":greeting?"greeting":capabilities?"capabilities":localHelpIntent(intent);
  if(!kind)return null;
  if(options.voice){
    const answer=kind==="connection_check"?"Your message came through. Go ahead."
      :kind==="greeting"?"Hi! I’m here. You can ask me a support question."
      :"I can answer questions about support policies and show you the source. For example, ask what happens when you cancel.";
    return {kind,answer};
  }
  const intro=kind==="connection_check"?"Your message came through. ":kind==="greeting"?"Hi! ":"";
  const lines=[intro+"I can help you find answers in the current policy documents and show the source.",
    'Try asking: "What is the refund deadline for an annual trial subscription?"'];
  if(options.workflowEnabled)lines.push("For a fictional duplicate charge, give me the case ID and order reference. I can check the records and propose a simulated refund or human review. A proposal needs your explicit confirmation; no real money moves.");
  lines.push("Use Voice to continue this same conversation by speaking, or type your next question here.");
  return {kind,answer:lines.join("\n\n")};
}

// Only discard standalone conversational fragments. A short but specific
// policy topic, tier, account detail or correction still reaches its normal
// route. Nothing here can prepare or approve an action.
export function isIncompleteVoiceInput(transcript: string) {
  const words = transcript.normalize("NFKC").toLowerCase().replace(/[’]/g, "'")
    .replace(/[.,!?\u3002\uFF1F\u3001\u2026]+/g, " ").trim().replace(/\s+/g, " ");
  return /^(?:(?:uh|um|hmm|er|ah)(?: (?:uh|um|hmm|er|ah))*|what|which|sorry|pardon|so|well|wait|happening|(?:so )?my question(?: is)?|what(?:'s| is) happening)$/.test(words);
}

export function isBarePolicyDeadline(question: string) {
  return /^(?:(?:please )?(?:tell me|give me) (?:the|that) deadline|what(?:'s| is| was) (?:the|that) deadline)[?.!]*$/i.test(question.trim().replace(/\s+/g, " "));
}

// A prior build could create a policy episode from a voice fragment. Retire
// that retrieval context only when its originating voice receipt proves the
// same episode. Keep the recorded conversation and all review drafts.
export function policyContextAfterVoiceRepair(state: ConversationContext, receipts: () => TurnReceipt[]) {
  const pending = state.policyReview;
  if (!pending || state.pendingQuestion !== pending.question ||
      !(isIncompleteVoiceInput(pending.question) || isBarePolicyDeadline(pending.question) ||
        supportHelp(pending.question,{ workflowEnabled:false }))) return state;
  const fromVoice = receipts().some(turn => {
    if (turn.source !== "voice" || turn.status !== "completed" || turn.input !== pending.question || !turn.prepared) return false;
    const evidence = JSON.parse(turn.prepared) as { kind?: string; nextContext?: ConversationContext };
    return evidence.kind === "clarification" && evidence.nextContext?.policyReview?.id === pending.id;
  });
  if (!fromVoice) return state;
  return { ...state, policyReview: undefined, pendingQuestion: undefined, topics: [] };
}
