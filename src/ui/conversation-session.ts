import {browserZone} from "../timezone.ts";
import type { KnowledgeReview } from "../policy/handoff.ts";
import { supportConfig, DEFAULT_SUPPORT_CONFIG, type SupportConfig } from "../support-config.ts";
import { supportBasePath } from "../support-base.ts";
import type { VoiceClient, VoiceStatus, VoiceTurnMetrics } from "agents/voice/client";
import type { PolicyChunk } from "../policy/chunks.ts";
import type { Proposal, Receipt } from "../workflow/store.ts";
import type { ToolEvent } from "../workflow/tools.ts";
import type { ObservationSnapshot } from "../observability.ts";
import { PREVIEW_CHECKS_PER_MINUTE, VOICE_CALL_MAX_MS } from "../conversation.ts";
import { containsJapaneseScript, ENGLISH_ONLY_NOTICE } from "../english-input.ts";
import { readAICapacity, capacityControls, capacityLevel, capacityMessage, type AICapacity } from "./ai-capacity.ts";
export interface Message {
    role: string;
    text: string;
    requestId?: string;
    source?: string;
}
export interface UsageRecord {
    requestId?: string;
    kind?: string;
    usage: {
        inputTokens?: number;
        outputTokens?: number;
    };
}
interface PendingChat {
    requestId: string;
    text: string;
}
type ChatDelivery = {
    requestId: string;
    status: "waiting" | "accepted" | "unconfirmed" | "rejected";
    reason?: string;
};
interface PendingAction {
    requestId: string;
    proposalId: string;
    kind?: "knowledge";
}
export interface Turn {
    requestId: string;
    status: string;
    source?: string;
    evidence?: {
        sources?: PolicyChunk[];
        toolEvents?: ToolEvent[];
        usage?: UsageRecord["usage"];
        kind?: string;
        result?: {
            trace?: {
                step: string;
                outcome: string;
            }[];
        };
    };
}
export interface ConversationState {
    callGreeting?: "ready" | "unavailable";
    callGreetingText?: string;
    dentalOperations?: {operation_id:string; status:string}[];
    dentalRecoveryUnavailable?: boolean;
    callEndsAt?: number;
    microphoneSetupPending?: boolean;
    voiceInputIncomplete?: boolean;
    turns?: Turn[];
    diagnosticsAllowed?: boolean;
    dentalDebugEnabled?: boolean;
    voiceDiagnosticsEnabled?: boolean;
    voiceProgress?: { id: string; microphone?: string; signal?: string; connection?: string; transcription?: string; receipt?: string };
    supportConfig: SupportConfig;
    room: string;
    authenticated: boolean;
    booting: boolean;
    connected: boolean;
    status: VoiceStatus;
    calling: boolean;
    voiceStarting?: boolean;
    processing: boolean;
    messages: Message[];
    streamingAssistant: string;
    interim: string;
    error: string;
    draft: string;
    chatDelivery?: ChatDelivery;
    pendingChat?: PendingChat;
    pendingAction?: PendingAction;
    knowledgeReviews: KnowledgeReview[];
    proposals: Omit<Proposal, "actor" | "basis_json">[];
    receipts: Receipt[];
    trace: {
        step: string;
        outcome: string;
    }[];
    usage: UsageRecord[];
    metrics: VoiceTurnMetrics[];
    toolEvents: ToolEvent[];
    observations?: ObservationSnapshot;
    visibleRequest?: string;
    capacity?: AICapacity;
    capacityChecking?: boolean;
}
interface SessionOptions {
    basePath?: string;
    createClient?: (room: string) => VoiceClient;
    request?: typeof fetch;
    storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}
const empty = (): ConversationState => ({ supportConfig: { ...DEFAULT_SUPPORT_CONFIG }, room: "", authenticated: false, booting: true, connected: false, status: "idle", calling: false, processing: false, messages: [], streamingAssistant: "", draft: "", interim: "", error: "", knowledgeReviews: [], proposals: [], receipts: [], trace: [], usage: [], metrics: [], toolEvents: [] });
export function mergeToolEvents(previous: ToolEvent[], incoming: ToolEvent[]) {
    const merged = new Map(previous.map(event => [event.invocationId, event]));
    for (const event of incoming) {
        const old = merged.get(event.invocationId);
        if (!old || old.phase === "start")
            merged.set(event.invocationId, event);
    }
    return [...merged.values()].sort((a, b) => a.at - b.at).slice(-64);
}
// SDK ownership stays here; React subscribes to immutable snapshots. No second
// audio pipeline, model provider or competing writer of canonical history.
export class ConversationSession {
    private state = empty();
    private listeners = new Set<() => void>();
    private client?: VoiceClient;
    private active = false;
    private generation = 0;
    private revision = -1;
    private controller?: AbortController;
    private cleanup: (() => void)[] = [];
    private sent = new Set<string>();
    private callReady = false;
    private voiceStep(field:"microphone"|"signal"|"connection"|"transcription"|"receipt", value:string) {
        const progress=this.state.voiceProgress;
        if(!progress || progress[field]===value)return;
        this.update({voiceProgress:{...progress,[field]:value}});
        console.info("loopp.voice_progress",{attemptId:progress.id,stage:field,status:value});
    }
    private voiceReadyTimer?: ReturnType<typeof setTimeout>;
    private chatAckTimer?: ReturnType<typeof setTimeout>;
    private callAttempt = 0;
    private callRejectionMessage = "";
    private voiceRetryAt = 0;
    private sdkStartup?:Promise<void>;
    private audioLevel=0;
    private audioListeners=new Set<(level:number)=>void>();
    getAudioLevel=()=>this.audioLevel;
    subscribeAudioLevel=(listener:(level:number)=>void)=>{this.audioListeners.add(listener);return()=>{this.audioListeners.delete(listener);};};
    private publishAudioLevel(value:number){this.audioLevel=Number.isFinite(value)?Math.max(0,Math.min(1,value)):0;for(const listener of this.audioListeners)listener(this.audioLevel);}
    private capacityFlight?: Promise<void>;
    private browserStarts = new Map<string, number>();
    private request: typeof fetch;
    private storage: SessionOptions["storage"];
    private factory: (room: string) => VoiceClient;
    private optionsClientProvided: boolean;
    private readonly basePath: string;
    constructor(options: SessionOptions) {
        this.basePath = supportBasePath(options.basePath);
        this.request = options.request ?? ((input, init) => fetch(
            typeof input === "string" ? new URL(input, location.origin) : input, { ...init, mode: "same-origin" }));
        this.storage = options.storage;
        this.optionsClientProvided = !!options.createClient;
        this.factory = options.createClient ?? (() => { throw Error("Voice SDK is not loaded"); });
    }
    getSnapshot = () => this.state;
    subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
    private update(next: Partial<ConversationState>) {
        if (!this.active)
            return;
        this.state = { ...this.state, ...next };
        for (const listener of this.listeners)
            listener();
    }
    private read<T>(key: string): T | undefined {
        try {
            return JSON.parse(this.storage.getItem(key) ?? "null") ?? undefined;
        }
        catch {
            return undefined;
        }
    }
    private persist(key: string, value: unknown) {
        try {
            if (value === undefined)
                this.storage.removeItem(key);
            else
                this.storage.setItem(key, JSON.stringify(value));
        }
        catch {
            this.update({ error: "This browser cannot retain unsent requests across reload. Keep this page open until the turn finishes." });
        }
    }
    private roomKey(kind: string, room: string) { return this.basePath + "loopp-" + kind + "-" + room; }
    private chatKey() { return this.roomKey("pending", this.state.room); }
    private actionKey() { return this.roomKey("action", this.state.room); }
    readDraft() { return this.state.draft; }
    rememberDraft(text: string) {
        if (this.state.authenticated && this.state.room)
            this.persist(this.roomKey("draft", this.state.room), text || undefined);
        this.update({ draft: text });
    }
    private detach() {
        this.debugRows=undefined;
        this.callAttempt++;
        this.clearVoiceReadyTimer();
        clearTimeout(this.chatAckTimer);
        this.publishAudioLevel(0);
        this.callRejectionMessage="";
        this.capacityFlight = undefined;
        for (const cleanup of this.cleanup)
            cleanup();
        this.cleanup = [];
        this.client?.disconnect();
        this.client = undefined;
        this.sent.clear();
        this.callReady = false;
        this.browserStarts.clear();
    }
    private clearVoiceReadyTimer() {
        clearTimeout(this.voiceReadyTimer);
        this.voiceReadyTimer = undefined;
    }
    async start() {
        this.active = true;
        const generation = ++this.generation;
        this.controller?.abort();
        this.controller = new AbortController();
        this.update({ booting: true });
        try {
            if (!this.optionsClientProvided) {
                const { VoiceClient } = await import("agents/voice/client");
                if (!this.active || generation !== this.generation) return;
                // The pinned SDK delegates host construction to PartySocket,
                // which supports a path after the current host. Keep its voice
                // transport and reconnect behavior for embedded installs.
                const host = this.basePath ? location.host + this.basePath : undefined;
                this.factory = room => {
                    const options={agent:"my-voice-agent",name:room,host,playbackRequestId:()=>this.playbackTurn?.id};
                    return new VoiceClient(options);
                };
            }
            const response = await this.request(this.basePath + "/api/session", { signal: this.controller.signal });
            if (!this.active || generation !== this.generation)
                return;
            if (response.ok) {
                const body = await response.json() as {
                    id: string;
                };
                if (this.active && generation === this.generation)
                    this.openRoom(body.id);
                await this.refreshCapacity();
            }
            else
                this.update({ booting: false, authenticated: false });
        }
        catch {
            if (this.active && generation === this.generation)
                this.update({ booting: false, error: "Unable to connect. Refresh to retry." });
        }
    }
    async login(code: string) {
        const generation = this.generation;
        try {
            const response = await this.request(this.basePath + "/api/login", { method: "POST", body: code, signal: this.controller?.signal });
            if (!this.active || generation !== this.generation)
                return;
            if (!response.ok) {
                this.update({ error: "That access code was not accepted." });
                return;
            }
            const body = await response.json() as {
                id: string;
            };
            if (this.active && generation === this.generation)
                this.openRoom(body.id);
            await this.refreshCapacity();
        }
        catch {
            if (this.active && generation === this.generation)
                this.update({ error: "Unable to open the preview. Try again." });
        }
    }
    private openRoom(room: string) {
        const expiredDraft = !this.state.authenticated ? this.state.draft : "";
        const expiryWarning = expiredDraft && this.state.pendingChat && this.state.chatDelivery?.status !== "accepted"
            ? "Delivery in the previous session was unconfirmed. Check any previous booking before resending."
            : "";
        this.detach();
        this.lastSpeechFrame=undefined;this.playbackTurn=undefined;
        const generation = ++this.generation;
        this.voiceRetryAt = 0;
        this.revision = -1;
        const pendingChat = this.read<PendingChat>(this.roomKey("pending", room));
        const draft = this.read<string>(this.roomKey("draft", room)) ?? pendingChat?.text ?? expiredDraft;
        this.state = { ...empty(), room, authenticated: true, booting: false, microphoneSetupPending: !!this.sdkStartup, draft, error: expiryWarning, pendingChat, pendingAction: this.read<PendingAction>(this.roomKey("action", room)) };
        if (pendingChat)
            this.chatUnconfirmed(pendingChat, "Checking the server for this saved message. You can retry the same request if it stays unconfirmed.");
        if (expiredDraft && draft === expiredDraft) this.rememberDraft(draft);
        this.update({});
        if(typeof document!=="undefined")document.cookie="loopp_zone="+encodeURIComponent(browserZone())+"; Path=/; SameSite=Lax";
        const client = this.factory(room);
        this.client = client;
        const current = () => this.active && generation === this.generation && this.client === client;
        const on = <K extends Parameters<VoiceClient["addEventListener"]>[0]>(name: K, callback: (value: any) => void) => {
            const listener = (value: any) => {
                if (current())
                    callback(value);
            };
            client.addEventListener(name, listener);
            this.cleanup.push(() => client.removeEventListener(name, listener));
        };
        const syncZone=()=>{if(typeof window!=="undefined" && client.connected)client.sendJSON({type:"viewer_timezone",zone:browserZone()});};
        if(typeof window!=="undefined"){
            window.addEventListener("loopp:timezone",syncZone);
            this.cleanup.push(()=>window.removeEventListener("loopp:timezone",syncZone));
        }
        on("connectionchange", (connected: boolean) => {
            if (!connected) {
                if (this.state.pendingChat && this.state.chatDelivery?.status !== "accepted")
                    this.chatUnconfirmed(this.state.pendingChat, "Connection lost before server confirmation. Your message is kept while the chat reconnects.");
                this.sent.clear();
                this.callAttempt++;
                this.clearVoiceReadyTimer();
                // The pinned SDK retains a local call across a socket close and
                // otherwise re-sends start_call on reconnect. End it explicitly:
                // never leave the microphone capturing or silently redial.
                const wasVoice = this.state.calling || this.state.voiceStarting;
                if(wasVoice)this.voiceStep("connection","Connection lost");
                if (this.state.calling) client.endCall();
                this.callReady = false;
                this.update({ calling: false, voiceStarting: false, interim: "", callGreeting: undefined, callEndsAt: undefined, ...(wasVoice ? { status: "idle", error: "Voice connection was lost. Your conversation is saved. Reconnect, then start voice again or continue in text." } : {}) });
            }
            this.update({ connected });
            if (connected) {syncZone();void this.refreshCapacity();}
        });
        on("statuschange", (status: VoiceStatus) => {
            if(status==="idle"){this.lastSpeechFrame=undefined;this.playbackTurn=undefined;}
            if (status === "listening" && !this.state.calling) return;
            if (status !== "idle" && this.state.calling) {
                this.callReady = true;
                this.clearVoiceReadyTimer();
            }
            // Speaking/thinking never disable capture. Only a real terminal idle ends
            // the active call; SDK audio capture and interruption remain in control.
            this.update({ status, ...(this.callReady ? status === "idle"
                ? { calling: false, voiceStarting: false, interim: "", callGreeting: undefined, callEndsAt: undefined }
                : { voiceStarting: false } : {}) });
        });
        on("custommessage",data=>{
            if(data?.type!=="local_audio_render" || !this.playbackTurn || this.playbackTurn.id!==data.requestId || !this.state.calling)return;
            const {id,end}=this.playbackTurn;
            this.playbackTurn=undefined;
            client.sendJSON({type:"client_measurement",requestId:id,voiceMs:Math.round(data.at-end)});
        });
        on("audiolevelchange",(level:number)=>{
            if(this.state.calling && level>=0.02)this.lastSpeechFrame=performance.now();
            this.publishAudioLevel(level);
            const progress=this.state.voiceProgress;
            if (progress && this.state.calling && !progress.signal && level>=0.02) {
                this.voiceStep("signal","Audio signal detected");
                client.sendJSON({type:"voice_start_stage",stage:"audio_signal",attemptId:progress.id});
            }
        });
        on("interimtranscript", (text: string | null) => {
            if(text && this.state.calling)this.voiceStep("transcription","Partial transcript received");
            this.update({ interim: text ?? "" });
        });
        on("transcriptchange", () => {
            const last = client.transcript.at(-1), canonical = this.state.messages.at(-1);
            if (last?.role === "assistant" && last.text !== canonical?.text && ["thinking", "speaking"].includes(client.status))
                this.update({ streamingAssistant: last.text });
        });
        on("turnmetrics", (metrics: VoiceTurnMetrics) => this.update({ metrics: [...this.state.metrics, metrics].slice(-12) }));
        on("error", (error: string | null) => {
            if (error) {
                if (this.state.calling && !this.callReady && this.state.voiceProgress?.connection!=="Call rejected by server")
                    this.voiceStep("connection","Voice setup failed");
                this.callAttempt++;
                this.clearVoiceReadyTimer();
                if(this.state.calling)client.endCall();
                this.callReady = false;
                this.update({ error:error==="Voice call was rejected"&&this.callRejectionMessage?this.callRejectionMessage:error, calling: false, voiceStarting:false, interim: "", callGreeting: undefined, callEndsAt: undefined });
                this.callRejectionMessage="";
                void this.refreshCapacity();
            }
        });
        on("custommessage", data => this.handle(data));
        client.connect();
    }
    private replay() {
        if (!this.client?.connected)
            return;
        for (const pending of [this.state.pendingChat, this.state.pendingAction]) {
            if (!pending || this.sent.has(pending.requestId))
                continue;
            this.sent.add(pending.requestId);
            if ("text" in pending) this.dispatchChat(pending);
            else this.client.sendJSON({ type: pending.kind === "knowledge" ? "policy_handoff_confirm" : "action_confirm", ...pending, confirmed: true });
        }
    }
    private dispatchChat(chat: PendingChat) {
        clearTimeout(this.chatAckTimer);
        this.update({ chatDelivery: { requestId: chat.requestId, status: "waiting" } });
        this.chatAckTimer = setTimeout(() => {
            this.chatUnconfirmed(chat, "No server confirmation arrived. Your message is kept. You can retry the same request.");
            try { this.refreshActionStatus(); } catch { /* Delivery is already marked unconfirmed. */ }
        }, 5_000);
        try {
            this.client?.sendJSON({ type: "text_message", ...chat });
        } catch {
            this.chatUnconfirmed(chat, "The browser could not send the message. Your message is kept. You can retry the same request.");
        }
    }
    private chatUnconfirmed(chat: PendingChat, reason: string) {
        clearTimeout(this.chatAckTimer);
        this.update({ chatDelivery: { requestId: chat.requestId, status: "unconfirmed", reason } });
    }
    retryChat() {
        const chat = this.state.pendingChat;
        if (chat && this.client?.connected && this.state.chatDelivery?.status === "unconfirmed")
            this.dispatchChat(chat);
    }
    private acceptChat(chat: PendingChat) {
        clearTimeout(this.chatAckTimer);
        this.sent.add(chat.requestId);
        if (this.state.draft.trim() === chat.text) this.rememberDraft("");
        this.update({ chatDelivery: { requestId: chat.requestId, status: "accepted" } });
    }
    private expireSession() {
        const chat = this.state.pendingChat;
        const unconfirmed = chat && this.state.chatDelivery?.status !== "accepted";
        if (unconfirmed && !this.state.draft) this.rememberDraft(chat.text);
        this.detach();
        this.update({ authenticated: false, connected: false, calling: false, callEndsAt: undefined, interim: "", capacity: undefined, error: unconfirmed
            ? "Your preview session expired before delivery was confirmed. Check any previous booking before resending."
            : "Your preview session expired. Open the preview again to continue." });
    }
    private lastSpeechFrame?:number;
    private playbackTurn?:{id:string;end:number};
    private debugRows?:string[];
    inspectTurn(id:string,signal:AbortSignal) {
        return this.measurementRequest("operator_turn",{requestId:id},signal,data=>{
            const turn=data.turn as import("../observability").TurnObservation | undefined;
            return turn?.requestId===id ? turn : undefined;
        });
    }
    measureConversation(signal:AbortSignal) {
        return this.measurementRequest("conversation_measurements",{},signal,data=>data.summary as import("../observability").ConversationSummary | undefined);
    }
    private measurementRequest<T>(type:string,fields:Record<string,string>,signal:AbortSignal,read:(data:Record<string,unknown>)=>T|undefined):Promise<T>{
        const client=this.client;
        if(!client?.connected || signal.aborted)return Promise.reject(Error("Reconnect to view measurements."));
        return new Promise((resolve,reject)=>{
            const nonce=crypto.randomUUID();
            const finish=()=>{clearTimeout(timer);signal.removeEventListener("abort",cancel);client.removeEventListener("custommessage",receive);};
            const cancel=()=>{finish();reject(Error("Measurement request cancelled."));};
            const receive=(message:unknown)=>{
                const data=message as Record<string,unknown>|null;
                if(data?.type!==type+"_result" || data.nonce!==nonce)return;
                finish();
                const value=read(data);
                if(value!==undefined)resolve(value);
                else reject(Error("No measurements were recorded for this request."));
            };
            const timer=setTimeout(()=>{finish();reject(Error("Measurement request timed out."));},8000);
            signal.addEventListener("abort",cancel,{once:true});client.addEventListener("custommessage",receive);
            client.sendJSON({type,...fields,nonce});
        });
    }
    downloadDebugLog() {
        if (!this.state.dentalDebugEnabled || !this.client?.connected || this.debugRows) return;
        this.debugRows=["# Conversation debug log"];
        this.client.sendJSON({type:"conversation_log_export"});
    }
    private handle(value: unknown) {
        if (!value || typeof value !== "object")
            return;
        const data = value as {
            type?: string;
            config?: unknown;
            dentalDebugEnabled?: boolean;
            row?: {seq:number;at:number;request_id:string;stage:string;detail:string};
            text?: string;
            operations?: {operation_id:string; status:string}[];
            operationId?: string;
            diagnosticsAllowed?: boolean;
            voiceDiagnosticsEnabled?: boolean;
            stage?: string;
            revision?: number;
            knowledgeReviews?: KnowledgeReview[];
            messages?: {
                role: string;
                content: string;
                requestId?: string;
                source?: string;
            }[];
            turns?: Turn[];
            requestId?: string;
            code?: string;
            proposals?: Omit<Proposal, "actor" | "basis_json">[];
            receipts?: Receipt[];
            trace?: {
                step: string;
                outcome: string;
            }[];
            usage?: UsageRecord["usage"];
            kind?: string;
            retryAfterMs?: number;
            snapshot?: ObservationSnapshot;
            source?: string;
            answerAvailable?: boolean; questionSaved?: boolean; durationMs?: number;
        };
        if(data.type==="voice_admission_rejected") {
            this.voiceStep("connection","Call rejected by server");
            this.callRejectionMessage=data.code==="call_allowance" ? "This preview conversation has used its voice-start allowance. Continue in text; no new voice call was started."
                : data.code==="busy" ? "Finish the current request before starting voice. Your conversation is saved."
                : data.code==="budget_exhausted" ? "There is not enough of today’s AI allowance for a voice call. No call was started."
                : data.code==="budget_unavailable" ? "Voice is paused because availability could not be checked." : "";
            if (data.code==="local_speech_unavailable")
                this.callRejectionMessage = "The local speech service is unavailable. You can continue in text.";
            return;
        }
        if (data.type === "voice_input_lost" && this.state.calling) {
            this.voiceStep("transcription","Speech service disconnected");
            this.update({ error: "The microphone connection dropped. The current request is still being processed. Read the result before restarting Voice." });
            return;
        }
        if (data.type === "voice_budget_pause") {
            this.endCall();
            const outcome = data.answerAvailable ? " Your reply is available in the conversation."
                : data.questionSaved ? " Your question is saved. No new answer was completed." : "";
            this.update({ error: "Voice paused because there isn’t enough of today’s AI allowance." + outcome });
            void this.refreshCapacity();
            return;
        }
        if (data.type === "voice_call_window" || data.type === "voice_call_timeout") {
            const duration = data.durationMs;
            if (!this.state.calling || typeof duration !== "number" || !Number.isInteger(duration) ||
                duration < 25_000 || duration > VOICE_CALL_MAX_MS) return;
            if (data.type === "voice_call_window") {
                this.voiceStep("connection","Speech service connected");
                this.update({ callEndsAt: Date.now() + duration });
            }
            else {
                const wait = Math.ceil((this.voiceRetryAt - Date.now()) / 1000);
                const resume = wait > 0 ? `Wait about ${wait} seconds, then start Voice again or use chat.` : "Start Voice again or continue in chat.";
                const length = duration === VOICE_CALL_MAX_MS ? "5-minute" : `${duration / 1000}-second`;
                this.update({ callEndsAt: undefined, error: `This ${length} call ended. Your conversation is saved. ${resume}` });
            }
            return;
        }
        if (data.type === "voice_greeting" || data.type === "voice_greeting_unavailable") {
            if (this.state.calling) this.update({ callGreeting: data.type === "voice_greeting" ? "ready" : "unavailable", callGreetingText: typeof data.text === "string" ? data.text.slice(0,240) : undefined });
            return;
        }
        if (data.type === "voice_input_incomplete" && this.state.calling) {
            this.update({ voiceInputIncomplete: true, callGreeting: undefined, interim: "" });
            return;
        }
        if (data.type === "turn_ack" && data.source === "voice") {
            const end=this.lastSpeechFrame;
            this.lastSpeechFrame=undefined;
            this.playbackTurn=data.requestId && end!==undefined && performance.now()-end<15000?{id:data.requestId,end}:undefined;
            this.voiceStep("receipt",data.requestId ? "Accepted · "+data.requestId : "Accepted");
            const hadCooldown = this.voiceRetryAt > 0;
            this.voiceRetryAt = 0;
            this.update({ voiceInputIncomplete: false, callGreeting: undefined, ...(hadCooldown ? { error: "" } : {}) });
        }
        if (data.type === "turn_ack" && data.source !== "voice") {
            const chat = this.state.pendingChat;
            if (chat && data.requestId === chat.requestId) this.acceptChat(chat);
            return;
        }
        if (data.type === "dental_debug_row" && data.row && this.debugRows) {
            const r=data.row;
            this.debugRows.push("## "+r.seq+" · "+r.stage+" · "+new Date(r.at).toISOString(),r.request_id,"    "+r.detail);
            return;
        }
        if (data.type === "dental_debug_end" && this.debugRows) {
            const url=URL.createObjectURL(new Blob([this.debugRows.join("\n\n")],{type:"text/markdown"}));
            this.debugRows=undefined;
            const link=document.createElement("a");link.href=url;link.download="conversation-debug.md";link.click();
            setTimeout(()=>URL.revokeObjectURL(url),1000);
            return;
        }
        if (data.type === "support_config") {
            this.update({ supportConfig: supportConfig(data.config), diagnosticsAllowed: data.diagnosticsAllowed === true,
                dentalDebugEnabled:data.dentalDebugEnabled===true,voiceDiagnosticsEnabled:data.voiceDiagnosticsEnabled===true });
            return;
        }
        if (data.type === "voice_progress" && this.state.calling) {
            if (data.stage === "server_received") this.voiceStep("connection","Start received by server");
            if (data.stage === "speech_detected") {
                this.playbackTurn=undefined;
                this.voiceStep("transcription","Speech detected · waiting for transcript");
                this.voiceStep("receipt","Waiting for final transcript");
            }
            if (data.stage === "transcript_final") this.voiceStep("transcription","Final transcript received");
            if (data.stage === "input_saved" && data.requestId) this.voiceStep("receipt","Saved · "+data.requestId);
            if (data.stage === "speech_failed") this.voiceStep("transcription","Speech service disconnected");
            return;
        }
        if (data.type === "observability" && Array.isArray(data.snapshot?.turns)) {
            this.update({ observations: data.snapshot, toolEvents: mergeToolEvents(this.state.toolEvents, data.snapshot.turns.flatMap(row => row.tools ?? [])) });
            return;
        }
        if (data.type === "session_expired") {
            this.expireSession();
            return;
        }
        if (data.type === "dental_operation_registered" && typeof data.operationId === "string") {
            const prior = this.state.dentalOperations ?? [];
            this.update({dentalRecoveryUnavailable:false, dentalOperations:[
                {operation_id:data.operationId,status:"in_progress"}, ...prior.filter(op=>op.operation_id!==data.operationId)
            ].slice(0,3)});
            return;
        }
        if (data.type === "dental_operations" && Array.isArray(data.operations)) {
            this.update({dentalRecoveryUnavailable:false, dentalOperations:data.operations.filter(
                op=>op && typeof op.operation_id==="string" && ["in_progress","succeeded","failed","unknown"].includes(op.status)
            ).slice(0,3)});
            return;
        }
        if (data.type === "dental_recovery_unavailable") {
            this.update({dentalRecoveryUnavailable:true});
            return;
        }
        if (data.type === "workflow_unavailable") {
            this.update({ error: "Action status is unavailable. Reconnect and check saved receipts before trying again." });
            return;
        }
        if (data.type === "tool_event") {
            const event = value as ToolEvent;
            if (typeof event.invocationId === "string" && typeof event.name === "string" && ["start", "completed", "failed", "cancelled"].includes(event.phase) && typeof event.at === "number")
                this.update({ toolEvents: mergeToolEvents(this.state.toolEvents, [event]) });
            if (event.name === "confirm_booking" && event.phase !== "start") this.refreshActionStatus();
            return;
        }
        if (data.type === "workflow") {
            this.update({ proposals: data.proposals ?? [], receipts: [...new Map([...this.state.receipts, ...data.receipts ?? []].map(receipt => [receipt.receipt_id, receipt])).values()] });
            return;
        }
        if (data.type === "workflow_trace") {
            this.update({ trace: data.trace ?? [] });
            return;
        }
        if (data.type === "model_usage" && data.usage) {
            if (data.requestId && this.state.usage.some(item => item.requestId === data.requestId))
                return;
            this.update({ usage: [...this.state.usage, { requestId: data.requestId, kind: data.kind, usage: data.usage }].slice(-12) });
            return;
        }
        if (data.type === "turn_rejected") {
            const chat = this.state.pendingChat, action = this.state.pendingAction;
            if (data.source === "chat" && data.requestId !== chat?.requestId) return;
            const waitSeconds = Math.ceil((data.retryAfterMs ?? 60000) / 1000);
            const error = data.code === "rate_limited"
                ? `This preview allows ${PREVIEW_CHECKS_PER_MINUTE} new requests per minute. Wait about ${waitSeconds} seconds, then try again.` + (chat && data.source !== "voice" ? " Your draft is restored." : "")
                : data.code === "english_only" ? ENGLISH_ONLY_NOTICE
                : data.code === "budget_exhausted" ? "There is not enough of today’s AI allowance for another reply. Your draft is saved."
                : data.code === "budget_unavailable" ? "Availability could not be checked. Your draft is saved."
                : data.code === "limit" ? "This preview has reached its turn limit. Your saved conversation is available."
                : data.code === "busy" ? "Another turn is finishing. Please try again."
                : data.code === "end_call_before_confirmation" ? "End the voice call before confirming the reviewed action."
                : "The request was not accepted. Please review it and try again.";
            // A rejected speech turn must not clear or restore an unrelated
            // pending typed draft or action in this same connection.
            if (data.source === "voice") {
                this.voiceStep("receipt","Rejected by server");
                if (data.code === "rate_limited") {
                    this.voiceRetryAt = Date.now() + waitSeconds * 1000;
                    this.update({ error: `This preview allows ${PREVIEW_CHECKS_PER_MINUTE} new requests per minute. Wait about ${waitSeconds} seconds, then say your question again. You can restart Voice if this call ends first.` });
                    return;
                }
                this.update({ error });
                return;
            }
            const patch: Partial<ConversationState> = { error };
            if (chat && (data.requestId === chat.requestId || !data.requestId && data.source !== "chat")) {
                if (this.state.chatDelivery?.status === "accepted") return;
                clearTimeout(this.chatAckTimer);
                this.browserStarts.delete(chat.requestId);
                const draft = this.readDraft() || chat.text;
                this.rememberDraft(draft);
                patch.pendingChat = undefined;
                patch.chatDelivery = { requestId: chat.requestId, status: "rejected", reason: error };
                this.persist(this.chatKey(), undefined);
            }
            if (action && data.source !== "chat" && (!data.requestId || data.requestId === action.requestId)) {
                patch.pendingAction = undefined;
                this.persist(this.actionKey(), undefined);
            }
            this.update(patch);
            if (data.code === "budget_exhausted" || data.code === "budget_unavailable") void this.refreshCapacity();
            return;
        }
        if (data.type !== "history" || !Array.isArray(data.messages) || typeof data.revision !== "number" || data.revision < this.revision)
            return;
        this.revision = data.revision;
        const patch: Partial<ConversationState> = { messages: data.messages.map(message => ({ role: message.role, text: message.content, ...(message.requestId?{requestId:message.requestId,source:message.source}:{}) })), turns:data.turns??[], streamingAssistant: "", processing: !!data.turns?.some(turn => turn.status === "pending"), connected: this.client?.connected ?? false };
        patch.knowledgeReviews = data.knowledgeReviews ?? this.state.knowledgeReviews;
        patch.toolEvents = mergeToolEvents(this.state.toolEvents, data.turns?.flatMap(turn => turn.evidence?.toolEvents ?? []) ?? []);
        const savedUsage = data.turns?.flatMap(turn => turn.evidence?.usage ? [{ requestId: turn.requestId, kind: turn.evidence.kind, usage: turn.evidence.usage }] : []) ?? [];
        patch.usage = [...new Map([...this.state.usage, ...savedUsage].map(item => [item.requestId ?? JSON.stringify(item), item])).values()].slice(-12);
        for (const [name, key] of [["pendingChat", this.chatKey()], ["pendingAction", this.actionKey()]] as const) {
            const pending = this.state[name], receipt = data.turns?.find(turn => turn.requestId === pending?.requestId);
            if (name === "pendingChat" && receipt && this.state.pendingChat && this.state.chatDelivery?.status !== "accepted")
                this.acceptChat(this.state.pendingChat);
            if (pending && receipt && receipt.status !== "pending") {
                if (name === "pendingChat" && this.browserStarts.has(pending.requestId))
                    patch.visibleRequest = pending.requestId;
                patch[name] = undefined;
                this.persist(key, undefined);
                if (receipt.status !== "completed")
                    patch.error = "The previous turn was interrupted or failed. It was not replayed. Check saved receipts before another action.";
            }
            else if (pending && receipt)
                this.sent.add(pending.requestId);
        }
        const trace = data.turns?.at(-1)?.evidence?.result?.trace;
        if (trace)
            patch.trace = trace;
        this.update(patch);
        void this.refreshCapacity();
        this.replay();
    }
    refreshCapacity = (): Promise<void> => {
        if (!this.active || !this.state.authenticated) return Promise.resolve();
        if (this.capacityFlight) return this.capacityFlight;
        const generation = this.generation;
        this.update({ capacityChecking: true });
        const flight = (async () => {
            try {
                const response = await this.request(this.basePath + "/api/ai-budget", { signal: this.controller?.signal });
                if (response.status === 401) {
                    if (this.active && generation === this.generation && this.state.authenticated) this.expireSession();
                    return;
                }
                if (!response.ok) throw Error("AI capacity unavailable");
                const capacity = readAICapacity(await response.json());
                if (this.active && generation === this.generation) this.update({ capacity });
            } catch {
                if (this.active && generation === this.generation) this.update({ capacity: undefined });
            } finally {
                if (this.active && generation === this.generation) this.update({ capacityChecking: false });
            }
        })();
        this.capacityFlight = flight;
        void flight.finally(() => { if (this.capacityFlight === flight) this.capacityFlight = undefined; });
        return flight;
    };
    sendText(text: string) {
        if (!text.trim()) return false;
        if (this.state.supportConfig.englishOnly && containsJapaneseScript(text)) {
            this.update({ error: ENGLISH_ONLY_NOTICE });
            return false;
        }
        if (!this.state.connected || !this.client?.connected) {
            this.update({ error: "Chat is disconnected. Reconnect before sending. Your draft is kept." });
            return false;
        }
        if (this.state.processing || this.state.pendingChat || this.state.pendingAction) return false;
        if (!capacityControls(this.state.capacity).chat) {
            this.update({ error: capacityMessage(this.state.capacity) });
            return false;
        }
        const pendingChat = { requestId: crypto.randomUUID(), text: text.trim() };
        this.browserStarts.set(pendingChat.requestId, performance.now());
        this.update({ error: "" });
        this.persist(this.chatKey(), pendingChat);
        if (!this.state.draft) this.rememberDraft(text);
        this.update({ pendingChat });
        this.replay();
        return true;
    }
    async startCall() {
        if(this.state.calling||this.state.voiceStarting)return;
        if (this.sdkStartup) return;
        const attempt=++this.callAttempt;
        this.callRejectionMessage="";
        // Keep the official AudioContext/microphone startup in the explicit click
        // activation. Server admission remains authoritative for every dispatch.
        // An unknown hint is refreshed, but never auto-starts a later microphone.
        if (capacityLevel(this.state.capacity) === "unknown") {
            this.update({ voiceStarting:false, error:capacityMessage(this.state.capacity) });
            void this.refreshCapacity();
            return;
        }
        if(attempt!==this.callAttempt||!this.active)return;
        const client = this.client;
        if (!client || !this.state.connected || this.state.calling || this.state.processing || this.state.pendingChat || this.state.pendingAction) {
            this.update({voiceStarting:false});
            return;
        }
        if (!capacityControls(this.state.capacity).voice) {
            this.update({voiceStarting:false, error: "There is not enough of today’s AI allowance to start a voice call." });
            return;
        }
        this.callReady = false;
        this.update({ calling: true, voiceStarting:true, microphoneSetupPending:true, error: "", callGreeting: undefined, callEndsAt: undefined, voiceInputIncomplete: false });
        const attemptId=this.state.voiceDiagnosticsEnabled?crypto.randomUUID():undefined;
        const logStartup=(stage:string)=>{
            if (attemptId || this.state.diagnosticsAllowed) client.sendJSON({type:"voice_start_stage",stage,attemptId});
        };
        if (attemptId) {
            this.update({voiceProgress:{id:attemptId,connection:"Waiting for microphone",transcription:"Waiting for speech",receipt:"Waiting for final transcript"}});
            this.voiceStep("microphone","Requesting microphone access");
        }
        logStartup("clicked");
        let timer:ReturnType<typeof setTimeout>|undefined;
        let timeoutNotice: string | undefined;
        try {
            const startup=client.startCall();
            this.sdkStartup=startup;
            const clearSetup = () => {
                if (this.sdkStartup !== startup) return;
                this.sdkStartup = undefined;
                const canRetry = timeoutNotice && this.client === client && this.active && this.state.error === timeoutNotice;
                this.update({ microphoneSetupPending: false, ...(canRetry
                    ? {error:"The previous microphone request has ended. Select Start voice call to try again."} : {}) });
            };
            void startup.then(clearSetup, clearSetup);
            await Promise.race([startup,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new DOMException("Microphone startup timed out","TimeoutError")),30_000);})]);
            if(attempt!==this.callAttempt)return;
            if (this.client !== client || !this.active)
                client.endCall();
            else {
                this.voiceStep("microphone","Microphone acquired");
                logStartup("microphone_ready");
                if (this.callReady) return;
                if(this.state.voiceProgress?.connection==="Waiting for microphone")this.voiceStep("connection","Waiting for server");
                this.voiceReadyTimer = setTimeout(() => {
                    if (attempt !== this.callAttempt || this.callReady) return;
                    this.voiceStep("connection","No response from speech service");
                    logStartup("connection_timeout");
                    this.endCall();
                    this.update({ error: "The voice service did not finish connecting. Try again or continue in chat." });
                }, 8000);
            }
        }
        catch (error) {
            if (attempt===this.callAttempt && this.client === client && this.active) {
                this.callAttempt++;
                client.endCall();
                this.callReady=false;
                const reason = error instanceof DOMException ? error.name : "";
                const stage = reason === "TimeoutError" ? "setup_timeout"
                    : ["NotAllowedError", "SecurityError"].includes(reason) ? "permission_blocked"
                    : ["NotFoundError", "NotReadableError"].includes(reason) ? "device_unavailable" : "setup_failed";
                logStartup(stage);
                this.voiceStep("microphone", stage==="permission_blocked"?"Permission blocked":stage==="device_unavailable"?"Microphone unavailable":stage==="setup_timeout"?"Microphone request timed out":"Microphone setup did not finish");
                const message = reason === "TimeoutError" ? "Microphone setup timed out. If the permission prompt is hidden, open this preview in a regular browser and allow microphone access."
                    : reason === "NotAllowedError" || reason === "SecurityError" ? "Microphone access is blocked. Allow it in this page’s site settings, then try Voice again."
                    : reason === "NotFoundError" || reason === "NotReadableError" ? "The microphone is unavailable. Connect a microphone or close the app using it, then try again."
                    : "Voice could not connect. Try again or continue in chat.";
                if (reason === "TimeoutError") timeoutNotice = message;
                this.update({ calling: false, voiceStarting:false, microphoneSetupPending:!!this.sdkStartup, error: message, callGreeting: undefined });
            }
        } finally { if(timer!==undefined)clearTimeout(timer); }
    }
    endCall() { this.publishAudioLevel(0);this.callAttempt++;this.clearVoiceReadyTimer();if(this.state.calling)this.client?.endCall(); this.callReady = false; this.update({ calling: false, voiceStarting:false, interim: "", callGreeting: undefined, callEndsAt: undefined }); }
    clearError() { this.update({error:""}); }
    confirmKnowledge(proposalId: string) { this.confirm(proposalId, "knowledge"); }
    confirm(proposalId: string, kind?: "knowledge") {
        if (!this.state.connected || this.state.calling || this.state.processing || this.state.pendingChat || this.state.pendingAction || this.actionNeedsReconciliation(proposalId))
            return;
        const pendingAction = { requestId: crypto.randomUUID(), proposalId, ...(kind ? { kind } : {}) };
        this.persist(this.actionKey(), pendingAction);
        this.update({ pendingAction, error: "" });
        this.replay();
    }
    reportDisplayError(message: string) { this.update({ error: message }); }
    noteVisible(requestId: string) {
        const started = this.browserStarts.get(requestId);
        if (started === undefined)
            return;
        this.browserStarts.delete(requestId);
        this.client?.sendJSON({ type: "client_measurement", requestId, visibleMs: performance.now() - started });
    }
    actionNeedsReconciliation(proposalId: string) { return !!this.state.observations?.turns.some(row => row.proposalId === proposalId && row.status === "outcome_unknown") && !this.state.receipts.some(receipt => receipt.proposal_id === proposalId) && !this.state.knowledgeReviews.some(review => review.id === proposalId && review.status === "queued" && review.ticketId); }
    refreshActionStatus() {
        if (this.state.connected)
            this.client?.sendJSON({ type: "history_request" });
    }
    dispose() { this.active = false; this.generation++; this.controller?.abort(); this.detach(); }
}
