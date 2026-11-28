// Offline presentation fixture. No fetch, VoiceClient, provider binding or real
// microphone is used. This entry is never imported by the production build.
import { createRoot } from "react-dom/client";
import { App } from "../../src/ui/App.tsx";
import type { ConversationSession, ConversationState } from "../../src/ui/conversation-session.ts";
import { PRICE_BASIS } from "../../src/observability.ts";
import "../../src/style.css";
import "../../src/host.css";
const mode = new URLSearchParams(location.search).get("state") ?? "normal";
const now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
const citation = "[Subscription policy v2.0, L9–L11](/api/policy-sources/ui-fixture/2.0#L9-L11)";
const source = "According to the current fictional policy:\n\n## Annual trial refunds\n\nAnnual subscriptions purchased during a trial may receive a refund within 14 calendar days of purchase.\n" + citation;
const listeners = new Set<() => void>();
const policySource={id:"local-chunk",documentId:"ui-fixture",title:"Subscription policy",version:"2.0",heading:"Annual trial refunds",text:"Annual subscriptions purchased during a trial may receive a refund within 14 calendar days of purchase.",lineStart:9,lineEnd:11,start:0,end:128,sourceHash:"0".repeat(64),effectiveFrom:"2026-01-01",effectiveTo:null};
let state: ConversationState = {
  supportConfig: { brand: "Loopp", product: "Local UI fixture · no AI requests", language: "en" },
  room: "local-ui-fixture", diagnosticsAllowed:true, authenticated: mode !== "login", booting: false, connected: true, status: mode === "speaking" ? "speaking" : "idle",
  calling: mode === "speaking", processing: false, messages: mode === "empty" || mode === "login" ? [] : Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: i % 2 ? source : "What is the refund deadline for an annual trial subscription?" })),
  streamingAssistant: mode === "streaming" ? source : "", interim: mode === "speaking" ? "I have another question about the deadline…" : "",
  error: mode === "stress" ? "Voice call could not start. Your conversation is saved. You can continue in chat." : "",
  draft: "",
  knowledgeReviews: [ { id: "local-knowledge", question: "Does the policy guarantee coverage for a lunar shipment?", followup: "Please check the annual plan, including exclusions.", reason: "insufficient_support", checks: { strategy: "Local UI fixture", candidateCount: 6, verifiedCount: 4, rejectedCount: 2 }, status: "pending", ticketId: null, expiresAt: now + 3600000 } ],
  proposals: [{ id: "local-refund", case_id: "LP-1042", order_ref: "ORD-2042", kind: "refund", amount: 4900, currency: "USD", currency_exponent: 2, target_charge: "SYNTHETIC-DUPLICATE", reason: "verified_duplicate", status: "pending", expires_at: now + 3600000, policy_text: "Verified fictional current policy", policy_url: "/api/policy-sources/ui-fixture/2.0#L9-L11", policy_title: "Billing policy", policy_version: "2.0" } as ConversationState["proposals"][number]],
  receipts: [], trace: [], usage: [], metrics: [], toolEvents: [],
  capacity: { day, resetAt: new Date(Date.parse(day + "T00:00:00Z") + 86400000).toISOString(), limitNeurons: 20000, baselineNeurons: 1000, reservedNeurons: mode === "blocked" ? 19000 : 16000, remainingReservationNeurons: mode === "blocked" ? 0 : 3000, providerReportedUsage: false },
  observations: { prices: PRICE_BASIS, turns: [{ requestId: "local-turn", source: "chat", status: mode === "uncertain" ? "outcome_unknown" : "completed", startedAt: now - 1200, endedAt: now, browserVisibleMs: 1350, simulated: true, calls: [{ id: "local-model", model: "local-fixture", startedAt: now - 1100, status: "completed", elapsedMs: 800, simulated: true, prompt: { note: "Synthetic UI data only. ".repeat(100), nested: { longReference: "SYNTHETIC-".repeat(30) } } }], tools: [], tts: [] }], speechCalls: [], sdkMetrics: [] }
};
if (mode === "empty" || mode === "login") { state.knowledgeReviews = []; state.proposals = []; }
state.turns=[{requestId:"local-turn",source:"chat",status:"completed",evidence:{kind:"answer",sources:[policySource]}},{requestId:"unsupported-turn",source:"chat",status:"completed",evidence:{kind:"escalation",sources:[]}}];
state.messages=state.messages.map((m,i)=>({...m,requestId:i<18?"older-turn-"+Math.floor(i/2):"local-turn",source:"chat"}));
function update(patch: Partial<ConversationState>) { state = { ...state, ...patch }; listeners.forEach(fn => fn()); }
// Explicitly disabled device capture in this labeled fixture, not in production.
navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("Offline UI fixture has no microphone", "NotAllowedError"); };
const session = {
  rememberDraft:(draft:string)=>update({draft}),
  getAudioLevel:()=>0,subscribeAudioLevel:()=>()=>{},
  getSnapshot: () => state, subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); }, start: async () => {document.documentElement.dataset.fixtureSessionStarts=String(Number(document.documentElement.dataset.fixtureSessionStarts??0)+1);}, dispose: () => {document.documentElement.dataset.fixtureSessionDisposals=String(Number(document.documentElement.dataset.fixtureSessionDisposals??0)+1);},
  reportDisplayError: () => {}, noteVisible: () => {}, refreshCapacity: async () => {}, refreshActionStatus: async () => {},
  clearError:()=>update({error:""}),
  login: async () => update({ authenticated: true }),
  sendText(text: string) { if (!text.trim() || mode === "blocked") return false; update({ draft: "", messages: [...state.messages, { role: "user", text }, { role: "assistant", text: "Local UI fixture reply. No AI request was made.\n" + citation }] }); return true; },
  startCall: async () => {document.documentElement.dataset.fixtureVoiceStarts=String(Number(document.documentElement.dataset.fixtureVoiceStarts??0)+1);update({ calling: true, status: "listening",error:"" });}, endCall: () => update({ calling: false, status: "idle", interim: "" }),
  actionNeedsReconciliation: () => mode === "uncertain",
  confirm(id: string) { update({ proposals: state.proposals.map(p => p.id === id ? { ...p, status: "completed" } : p), receipts: [...state.receipts, { proposal_id: id, receipt_id: "LOCAL-ONLY-RECEIPT", kind: "refund", target_charge: "SYNTHETIC-DUPLICATE" } as ConversationState["receipts"][number]] }); },
  confirmKnowledge(id: string) { update({ knowledgeReviews: state.knowledgeReviews.map(r => r.id === id ? { ...r, status: "queued", ticketId: "LOCAL-ONLY-TICKET" } : r) }); }
} as unknown as ConversationSession;
createRoot(document.getElementById("app")!).render(<App session={session} initialOpen={new URLSearchParams(location.search).get("support")!=="closed"}/>);
