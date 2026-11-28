import {validZone} from "./timezone.ts";
import {newMeter as dentalPolicyMeter} from "./policy/store";
import {recordingInference} from "./dental/shadow-latency.ts";
import {recordingSpeech} from "./dental/recording-tts.ts";
import { voiceLabCloud } from "./voice-lab";
import { dentalConversation, type DentalTopic } from "./dental/agent";
import { defaults, people } from "./dental/domain";
import { DentalStore } from "./dental/store";
import { retrieveDentalPolicy } from "./dental/policy";
import { interpretDentalTurn, type ProposalRef } from "./dental/agent-intent";
import type { Transcriber } from "agents/voice";
import { withPcmHeartbeat } from "./voice-input-heartbeat";
import { containsJapaneseScript } from "./english-input.ts";
import { KnowledgeHandoffs } from "./policy/handoff";
import { budgetedAI, DailyAIBudget, DailyAIBudgetError, aiBudgetError, budgetAvailability, VOICE_REPLY_HEADROOM } from "./ai-budget";
import { policyDecision, checkInsufficientKnowledge, streamPolicySources, verifyPolicySource, type PolicySelection } from "./policy/response";
import { extractReferences } from "./workflow/references";
import { supportConfig, type SupportConfig } from "./support-config";
import { isBarePolicyDeadline, isIncompleteVoiceInput, policyContextAfterVoiceRepair, supportHelp } from "./support-help";
import { VOICE_GREETING } from "./voice-greeting";
// Adapted from Cloudflare's MIT-licensed voice-agent example.
// https://github.com/cloudflare/agents/tree/263a5b9e8cd8ff0bb55fe71a6ff8271984633443/examples/voice-agent
import { Agent, routeAgentRequest, type Connection, type ConnectionContext } from "agents";
import { withVoice, WorkersAIFluxSTT, WorkersAITTS, type VoiceTurnContext } from "agents/voice";
import { authenticatedSession, readCredentialBytes, session, sessionPayload, signature } from "./auth";
import { demoPatient, demoPatientCookie } from "./dental/demo-session";
import { supportBasePath, supportCookieName, supportRoute } from "./support-base";
import { DemoWorkflow, workflowText } from "./workflow/store";
import { isWorkflowQuestion, reviewWorkflowTurn } from "./workflow/agent";
import { createWorkflowTools, type ToolEvent } from "./workflow/tools";
import { workflowHTTP } from "./workflow/http";
import { ObservationStore, SynthesisAttribution, observeBinding, failureCode, recoveryText, publicObservations, dentalTrace } from "./observability";
import { boundedRead } from "./recovery";
import { openGeminiLive } from "./gemini-live";
import { policyHTTP } from "./policy/http";
import { answerPolicy, isExactPolicyRecall } from "./policy/answer";
import { sessionConnection, spokenPolicyText, TurnLedger,previewTurnLimit,previewVoiceStartLimit,previewCallMilliseconds, type ConversationContext } from "./conversation";
interface Env {
    DEMO_RESET_CODE?: string;
    DENTAL_BOOKING_ENABLED?: string;
    DENTAL_DEEPSEEK_FLASH?: string;
    DENTAL_ENGLISH_ONLY?: string;
    DENTAL_DEMO_PATIENT?: string;
    DENTAL_ISOLATED_DEMO?: string;
    DENTAL_VOICE_DIAGNOSTICS?: string;
    DENTAL_TURN_DEBUG?: string;
    SUPPORT_DIAGNOSTICS?: string;
    AI_DAILY_NEURON_LIMIT?: string;
    AI_BUDGET_INITIAL_DAY?: string;
    AI_BUDGET_INITIAL_NEURONS?: string;
    AI_BUDGET_ENFORCEMENT?: string;
    AI_BUDGET_BYPASS_UNTIL?: string;
    SUPPORT_CONFIG?: string;
    SUPPORT_BASE_PATH?: string;
    PREVIEW_TURN_LIMIT?:string;
    PREVIEW_CALL_SECONDS?:string;
    PREVIEW_VOICE_START_LIMIT?:string;
    DEMO_WORKFLOW_ENABLED?: string;
    GEMINI_API_KEY?: string;
    VOICE_BENCHMARK_TOOLS?: string;
    VOICE_LAB_CLOUDFLARE?: string;
    AI: Ai;
    MyVoiceAgent: DurableObjectNamespace;
    TEST_ACCESS_KEY: string;
    SESSION_SIGNING_KEY: string;
    SESSION_KEY_ID: string;
    POLICY_DB?: D1Database;
    POLICY_INDEX?: Vectorize;
    POLICY_ADMIN_ENABLED?: string;
}
const VoiceAgent = withVoice(Agent, { maxMessageCount: 40, historyLimit: 20 });
export class MyVoiceAgent extends VoiceAgent<Env> {
    transcriber = new WorkersAIFluxSTT(this.env.AI);
    private nativeTts = new WorkersAITTS(this.env.AI);
    private get dentalEnabled() { return this.env.DENTAL_BOOKING_ENABLED === "true"; }
    private get dentalUsesDeepSeek() { return this.env.DENTAL_DEEPSEEK_FLASH === "true"; }
    private get englishOnly() { return this.dentalEnabled && this.env.DENTAL_ENGLISH_ONLY === "true"; }
    private get voiceDiagnosticsEnabled() { return this.dentalEnabled && this.env.DENTAL_VOICE_DIAGNOSTICS === "true"; }
    private readonly voiceAttempts = new Map<string,string>();
    private voiceProgress(connection: Connection, stage: string, requestId?: string, notify=true) {
        if (!this.voiceDiagnosticsEnabled) return;
        const attemptId=this.voiceAttempts.get(connection.id);
        console.info("loopp.voice_progress",JSON.stringify({attemptId,connectionId:connection.id,stage,requestId}));
        if (attemptId) try {
            this.ctx.storage.sql.exec("INSERT INTO loopp_voice_progress (attempt_id,stage,request_id,observed_at) VALUES(?,?,?,?)",
                attemptId,stage,requestId??null,new Date().toISOString());
            this.ctx.storage.sql.exec("DELETE FROM loopp_voice_progress WHERE seq <= (SELECT MAX(seq)-48 FROM loopp_voice_progress)");
        } catch {}
        if (notify) try {connection.send(JSON.stringify({type:"voice_progress",stage,requestId}));} catch {}
    }
    private get greeting() { return this.dentalEnabled ? "Welcome to Demo Dental Clinic. I can help you schedule a routine cleaning. What would you like to do?" : VOICE_GREETING; }
    protected dentalNow() { return new Date(); }
    protected get recordingVoiceTiming() { return false; }
    protected dentalPatientForConnection(_request: Request) {
        return this.env.DENTAL_DEMO_PATIENT || people.demo_actor_selection.default_patient_id;
    }
    protected dentalPolicy(query:string, plan:"care_member"|"general", day:string, topic:DentalTopic, id:string, rules:Awaited<ReturnType<DentalStore["activeRules"]>>) {
        const meter=dentalPolicyMeter();
        let sources=0;
        return retrieveDentalPolicy({AI:this.modelBinding(id), POLICY_DB:this.policyDatabase(), POLICY_INDEX:this.env.POLICY_INDEX},query,plan,day,topic,rules,meter)
            .then(result=>{sources=result.length;return result;})
            .finally(()=>this.observer.update(id,turn=>{
                const mode=this.dentalPreviewMode();
                turn.policyReads={index:mode==="local-qwen-semantic"?"Local BGE index":mode==="local-qwen"?"Local policy index":mode==="scripted"?"Fixture index":undefined,cloud:mode==="live"||mode==="live-deepseek",queries:(turn.policyReads?.queries??0)+meter.vectorQueries,sources:(turn.policyReads?.sources??0)+sources};
            }));
    }
    private dentalInstance?: { actor:string; patient:string; expiresAt:number; ready:Promise<DentalStore> };
    private dentalGeneration=0;
    private dentalPresentation: Promise<unknown> = Promise.resolve();
    private speechInputs = new Map<string, ReturnType<MyVoiceAgent["beginDentalInput"]>>();
    private readonly voiceInputLoss = new Map<string, ReturnType<typeof setTimeout>>();
    private dentalStore(connection:Connection) {
        const state = connection.state as { actorId?:string; dentalPatientId?: string }|null;
        if(!state?.actorId || !state.dentalPatientId || !this.env.POLICY_DB || this.expiry(connection)<=Date.now()) throw Error("Dental session unavailable");
        const actor=state.actorId, patient=state.dentalPatientId, expiresAt=this.expiry(connection);
        if(this.dentalInstance && (this.dentalInstance.actor!==actor || this.dentalInstance.patient!==patient || this.dentalInstance.expiresAt!==expiresAt)) throw Error("Session mismatch");
        if(!this.dentalInstance) {
            const store=new DentalStore(this.env.POLICY_DB,{conversationId:actor,patientId:patient,expiresAt,
                singleUpcoming:this.env.DENTAL_ISOLATED_DEMO==="true"},()=>this.dentalNow());
            const ready=store.initialize().then(()=>store).catch(error=>{ this.dentalInstance=undefined;throw error; });
            this.dentalInstance={actor,patient,expiresAt,ready};
        }
        return this.dentalInstance.ready;
    }
    private beginDentalInput(connection:Connection) {
        const generation=++this.dentalGeneration;
        const epoch=this.dentalPresentation.then(()=>this.dentalStore(connection)).then(store=>store.startInput());
        // The STT callback is synchronous. The authoritative final path awaits this same promise.
        this.ctx.waitUntil(epoch.catch(()=>{}));
        return {generation,epoch};
    }
    protected speechProvider(_connection:Connection):Transcriber {
        return this.dentalEnabled ? withPcmHeartbeat(this.transcriber) : this.transcriber;
    }
    createTranscriber(connection: Connection):Transcriber|null {
        const provider=this.speechProvider(connection);
        if(!this.dentalEnabled) return provider;
        return {createSession: options=>provider.createSession({
            ...options,
            onInterim: text=>{
                if (!this.englishOnly || !containsJapaneseScript(text)) options?.onInterim?.(text);
            },
            onSpeechStart: text=>{
                if(this.speaker===connection.id && this.expiry(connection)>Date.now()) {
                    this.speechInputs.set(connection.id,this.beginDentalInput(connection));
                    this.voiceProgress(connection,"speech_detected");
                }
                options?.onSpeechStart?.(text);
            },
            onFatalError: error=>{
                if (this.voiceInputLoss.has(connection.id)) return;
                this.voiceProgress(connection,"speech_failed");
                const active = this.active;
                if (!active || active.connectionId !== connection.id || this.ledger.receipt(active.id)?.source !== "voice") {
                    options?.onFatalError?.(error);
                    return;
                }
                // The SDK's fatal handler cancels its pipeline. Drain the already
                // accepted transcript first, without replaying it or taking new input.
                this.voiceInputLoss.set(connection.id, setTimeout(() => {
                    this.voiceInputLoss.delete(connection.id);
                    options?.onFatalError?.(error);
                }, 20_000));
                try {
                    connection.send(JSON.stringify({type:"voice_input_lost"}));
                } catch {}
            }
        })};
    }
    private clearVoiceInputLoss(connectionId: string) {
        clearTimeout(this.voiceInputLoss.get(connectionId));
        this.voiceInputLoss.delete(connectionId);
    }
    private replyContexts = new Map<string, {
        requestId: string;
        signal: AbortSignal;
    }>();
    private synthesisTickets = new SynthesisAttribution();
    private speechCallId?: string;
    private voiceBudgetStop?: { requestId?: string; answerAvailable: boolean };
    private voiceAdmissions = new Map<string, symbol>();
    private observations?: ObservationStore;
    private knowledgeInstance?: KnowledgeHandoffs;
    private get knowledge() { return this.knowledgeInstance ??= new KnowledgeHandoffs(this.ctx.storage.sql, operation => this.ctx.storage.transactionSync(operation)); }
    private get observer() { return this.observations ??= new ObservationStore(this.ctx.storage.sql); }
    protected providerBinding(): Ai { return this.env.AI; }
    protected simulatedProvider() { return false; }
    protected dentalPreviewMode(): SupportConfig["dentalPreview"] {
        if (this.simulatedProvider()) return "scripted";
        if (!this.env.AI || !this.env.POLICY_INDEX) return "unavailable";
        return this.dentalUsesDeepSeek ? "live-deepseek" : "live";
    }
    protected speechIsLocal() { return false; }
    protected voiceServiceReady(): boolean | Promise<boolean> { return true; }
    protected synthesizeSpeech(text: string, signal?: AbortSignal) { return this.nativeTts.synthesize(text, signal); }
    protected providerModelLabel(model: string) { return model; }
    protected policySearchMode(): "keyword" | "vector" { return "vector"; }
    protected policyDatabase() { return this.env.POLICY_DB!; }
    private get debugEnabled() {
        return this.dentalEnabled && this.env.DENTAL_ISOLATED_DEMO === "true" && this.env.DENTAL_TURN_DEBUG === "true";
    }
    private debugStep(requestId:string, stage:string, detail:unknown) {
        if (!this.debugEnabled) return;
        const sql=this.ctx.storage.sql;
        sql.exec("CREATE TABLE IF NOT EXISTS dental_debug_steps (seq INTEGER PRIMARY KEY, at INTEGER, request_id TEXT, stage TEXT, detail TEXT)");
        sql.exec("INSERT INTO dental_debug_steps(at,request_id,stage,detail) VALUES(?,?,?,?)",Date.now(),requestId,stage,JSON.stringify(detail));
    }
    private debugBinding(requestId:string) {
        const binding=this.providerBinding();
        if (!this.debugEnabled) return binding;
        return new Proxy(binding,{get:(target,key)=>{
            if (key !== "run") return Reflect.get(target,key,target);
            return async (model:string, input:{messages?:unknown[]}, options?:unknown)=>{
                if (!Array.isArray(input?.messages)) return Reflect.apply(target.run,target,[model,input,options]);
                this.debugStep(requestId,"model request",{model,messages:input.messages});
                try {
                    const result=await Reflect.apply(target.run,target,[model,input,options]);
                    const reply=result as {response?:unknown;choices?:{message?:{content?:unknown};finish_reason?:string}[]};
                    const choice=reply?.choices?.[0];
                    this.debugStep(requestId,"model response",{model,content:choice?.message?.content ??
                        (typeof reply?.response==="string" ? reply.response : null),finish:choice?.finish_reason});
                    return result;
                } catch(error) {
                    this.debugStep(requestId,"model error",{model,code:failureCode(error)});
                    throw error;
                }
            };
        }});
    }
    private modelBinding(requestId: string) { return observeBinding(budgetedAI(this.debugBinding(requestId), this.env.POLICY_DB, this.env), this.observer, requestId, () => this.publishObservations(), this.dentalEnabled ? dentalTrace : undefined, model => this.providerModelLabel(model)); }
    tts = { synthesize: async (text: string, signal?: AbortSignal) => {
            const requestId = this.synthesisTickets.take(text);
            const started = Date.now();
            let ok = false;
            try {
                if (this.voiceBudgetStop && this.voiceBudgetStop.requestId === requestId) return null;
                const audio = this.recordingVoiceTiming && !this.speechIsLocal()
                    ? await recordingSpeech(()=>this.env.AI.run("@cf/deepgram/aura-1",{text,speaker:"asteria"},
                        {returnRawResponse:true,signal}) as unknown as Promise<Response>,signal,
                        (attempt,status)=>this.debugStep(requestId??"greeting","speech provider",{attempt,status,characters:text.length}))
                    : await this.synthesizeSpeech(text, signal);
                ok = !!audio;
                return audio;
            }
            catch (error) {
                if (aiBudgetError(error)?.code !== "exhausted" || !this.speaker ||
                    (this.active && this.active.id !== requestId)) throw error;
                // Preserve text produced by the SDK even when it cannot be read aloud.
                this.voiceBudgetStop = { requestId, answerAvailable: !!requestId };
                return null;
            }
            finally {
                if (requestId) {
                    this.observer.tts(requestId, text, Date.now() - started, ok, this.speechIsLocal());
                    this.publishObservations();
                }
            }
        } };
    private publishObservations() {
        // The dental drawer requests room totals and individual traces on demand.
        if(this.dentalEnabled) return;
        const snapshot = publicObservations(this.observer.snapshot(), false);
        for (const connection of this.getConnections())
            if (this.expiry(connection) > Date.now()) {
                try {
                    connection.send(JSON.stringify({ type: "observability", snapshot }));
                }
                catch { }
            }
    }
    private securedConnection(connection: Connection) {
        return sessionConnection(connection, Date.now, this.env.SESSION_KEY_ID, data => {
            if (typeof data !== "string")
                return;
            try {
                const message = JSON.parse(data);
                if (message.type === "turn_metrics") {
                    this.observer.sdk(message);
                    this.publishObservations();
                }
            }
            catch { }
        });
    }
    private speaker: string | null = null;
    private callTimer: ReturnType<typeof setTimeout> | undefined;
    private ledgerInstance?: TurnLedger;
    private active?: {
        id: string;
        connectionId: string;
        signal?: AbortSignal;
        dentalInput?:ReturnType<MyVoiceAgent["beginDentalInput"]>;
        dentalProposal?:ProposalRef & { eventId:string };
    };
    constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, { ...env, AI: budgetedAI(env.AI, env.POLICY_DB, env) });
        const receive = this.onMessage.bind(this);
        // Decorate admission only. All accepted audio/text uses the official pipeline.
        this.onMessage = async (connection, message) => {
            let parsed: Record<string, unknown> | undefined;
            if (typeof message === "string") {
                if (message.length > 4096)
                    return this.reject(connection, undefined, "invalid");
                try {
                    const value = JSON.parse(message);
                    if (value && typeof value === "object" && !Array.isArray(value))
                        parsed = value;
                }
                catch {
                    return;
                }
                if (!parsed)
                    return;
            }
            const expiry = this.expiry(connection);
            if (!expiry && parsed?.type === "hello")
                return receive(this.securedConnection(connection), message);
            if (!expiry || expiry <= Date.now()) {
                if (parsed?.type === "text_message")
                    this.logChatDelivery(parsed.requestId, "rejected", "session_expired");
                connection.send(JSON.stringify({ type: "session_expired" }));
                connection.close(1008, "Session expired");
                return;
            }
            // The authenticated websocket route is bound to the session's own room.
            if(parsed?.type==="viewer_timezone"){
                connection.setState({...connection.state,viewerZone:validZone(parsed.zone)});
                return;
            }
            if(parsed?.type==="conversation_measurements"){
                connection.send(JSON.stringify({type:"conversation_measurements_result",nonce:parsed.nonce,summary:this.observer.conversationSummary()}));
                return;
            }
            if(parsed?.type==="operator_turn"){
                const turn=typeof parsed.requestId==="string"?this.observer.get(parsed.requestId):undefined;
                connection.send(JSON.stringify({type:"operator_turn_result",nonce:parsed.nonce,turn}));
                return;
            }
            if(parsed?.type==="conversation_log_export" && this.debugEnabled){
                for(const [index,turn] of this.observer.snapshot().turns.entries()){
                    const row={seq:index+1,at:turn.startedAt,request_id:turn.requestId,stage:turn.source,detail:JSON.stringify(turn)};
                    connection.send(JSON.stringify({type:"dental_debug_row",row}));
                }
                connection.send(JSON.stringify({type:"dental_debug_end"}));
                return;
            }
            if(parsed?.type==="dental_debug_export" && this.debugEnabled){
                const actor=(connection.state as {actorId?:string}|null)?.actorId;
                const expires=parsed.expires;
                if(!actor || typeof expires!=="number" || expires<=Date.now() ||
                    parsed.proof!==await signature("activity:"+actor+":"+expires,this.env.SESSION_SIGNING_KEY)){
                    connection.send(JSON.stringify({type:"dental_debug_end"}));
                    return;
                }
                const sql=this.ctx.storage.sql;
                const exists=sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dental_debug_steps'").toArray().length;
                if (exists) for(const row of sql.exec("SELECT * FROM dental_debug_steps ORDER BY seq"))
                    connection.send(JSON.stringify({type:"dental_debug_row",row}));
                connection.send(JSON.stringify({type:"dental_debug_end"}));
                return;
            }
            if (parsed?.type === "history_request") {
                this.sendHistory(connection);
                this.publishObservations();
                void this.sendWorkflow(connection);
                await this.restoreDentalOperations(connection);
                return;
            }
            if (parsed?.type === "client_measurement") {
                if (typeof parsed.requestId==="string" && typeof parsed.voiceMs==="number")
                    this.observer.voiceTiming(parsed.requestId,parsed.voiceMs);
                if (typeof parsed.requestId === "string" && typeof parsed.visibleMs === "number") {
                    this.observer.browserTiming(parsed.requestId, parsed.visibleMs);
                    this.publishObservations();
                }
                return;
            }
            if (this.dentalEnabled && (parsed?.type === "policy_handoff_confirm" || parsed?.type === "action_confirm"))
                return this.reject(connection, parsed.requestId, "unsupported");
            if (parsed?.type === "voice_start_stage") {
                if (this.voiceDiagnosticsEnabled && typeof parsed.stage === "string" && typeof parsed.attemptId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(parsed.attemptId) &&
                    ["clicked","microphone_ready","audio_signal","permission_blocked","device_unavailable","setup_timeout","setup_failed","connection_timeout"].includes(parsed.stage)) {
                    if (parsed.stage === "clicked") this.voiceAttempts.set(connection.id,parsed.attemptId);
                    if (this.voiceAttempts.get(connection.id) === parsed.attemptId) this.voiceProgress(connection,parsed.stage,undefined,false);
                }
                if (this.env.SUPPORT_DIAGNOSTICS === "operator" && typeof parsed.stage === "string" &&
                    ["clicked", "microphone_ready", "permission_blocked", "device_unavailable", "setup_timeout", "setup_failed"].includes(parsed.stage))
                    console.info("loopp.voice_start", JSON.stringify({ connectionId: connection.id, stage: parsed.stage }));
                return;
            }
            if (parsed?.type === "voice_progress_history") {
                if (this.voiceDiagnosticsEnabled) {
                    const entries=this.ctx.storage.sql.exec("SELECT attempt_id AS attemptId,stage,request_id AS requestId,observed_at AS at FROM loopp_voice_progress ORDER BY seq DESC LIMIT 48").toArray().reverse();
                    connection.send(JSON.stringify({type:"voice_progress_history",entries}));
                }
                return;
            }
            if (parsed?.type === "start_call") {
                console.info("loopp.voice_start", JSON.stringify({ connectionId: connection.id, stage: "server_received" }));
                this.voiceProgress(connection,"server_received");
            }
            if (parsed?.type === "policy_handoff_confirm")
                return this.confirmKnowledgeHandoff(connection, parsed);
            if (parsed?.type === "action_confirm")
                return this.confirmAction(connection, parsed);
            if (parsed?.type === "end_call") this.voiceAdmissions.delete(connection.id);
            // An interrupt stops playback. Only the next final utterance can
            // amend or accept the completed, displayed offer.
            if (parsed?.type === "conversation_markdown_request" && this.dentalEnabled) {
                connection.send(JSON.stringify({type:"conversation_markdown",filename:"conversation.md",text:this.ledger.dentalTranscript()}));
                return;
            }
            if (parsed?.type === "text_message") {
                const rejectChat = (code: string, retryAfterMs?: number) => {
                    this.logChatDelivery(parsed.requestId, "rejected", code);
                    return this.reject(connection, parsed.requestId, code, retryAfterMs, "chat");
                };
                if (typeof parsed.text !== "string" || typeof parsed.requestId !== "string" || parsed.text.length > 1000)
                    return rejectChat("invalid");
                if (this.englishOnly && containsJapaneseScript(parsed.text)) return rejectChat("english_only");
                const previous=this.ledger.receipt(parsed.requestId);
                const dentalInput=this.dentalEnabled && !previous && parsed.text.trim() && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(parsed.requestId)
                    ? this.beginDentalInput(connection) : undefined;
                if (!previous) {
                    const blocked = await this.budgetBlock("chat");
                    if (this.expiry(connection) <= Date.now()) {
                        this.logChatDelivery(parsed.requestId, "rejected", "session_expired");
                        return;
                    }
                    if (blocked && !this.ledger.receipt(parsed.requestId)) return rejectChat(blocked);
                }
                const reservation = this.ledger.reserve(parsed.requestId, "chat", parsed.text);
                if (reservation.kind === "duplicate") {
                    this.logChatDelivery(parsed.requestId, "already_accepted", reservation.receipt.status);
                    connection.send(JSON.stringify({ type: "turn_ack", requestId: parsed.requestId, status: reservation.receipt.status, duplicate: true }));
                    this.sendHistory(connection);
                    return;
                }
                if (reservation.kind !== "accepted")
                    return rejectChat(reservation.kind, "retryAfterMs" in reservation ? reservation.retryAfterMs : undefined);
                this.active = { id: parsed.requestId, connectionId: connection.id, dentalInput };
                this.logChatDelivery(parsed.requestId, "accepted", "pending");
                try {
                    connection.send(JSON.stringify({ type: "turn_ack", requestId: parsed.requestId, status: "pending" }));
                } catch {
                    this.logChatDelivery(parsed.requestId, "ack_unavailable");
                }
                this.observer.begin(parsed.requestId, "chat", this.simulatedProvider());
            }
            if (message instanceof ArrayBuffer && this.speaker !== connection.id)
                return;
            return receive(this.securedConnection(connection), message);
        };
    }
    private async budgetBlock(mode: "chat" | "voice") {
        try {
            const availability = budgetAvailability(await new DailyAIBudget(this.env.POLICY_DB, this.env).snapshot(), this.env.PREVIEW_CALL_SECONDS);
            return availability[mode] ? undefined : "budget_exhausted";
        } catch {
            return "budget_unavailable";
        }
    }
    private finishBudgetedVoice(requestId?: string) {
        const stop = this.voiceBudgetStop;
        const connection = [...this.getConnections()].find(candidate => candidate.id === this.speaker);
        if (!stop || stop.requestId !== requestId || !connection) return;
        this.voiceBudgetStop = undefined;
        const answerAvailable = stop.answerAvailable && !!requestId && this.ledger.receipt(requestId)?.status === "completed";
        connection.send(JSON.stringify({ type: "voice_budget_pause", answerAvailable, questionSaved: !!requestId }));
        // Let the SDK finish saving the turn and its final status first.
        const callId = this.speechCallId;
        setTimeout(() => {
            if (this.speaker === connection.id && this.speechCallId === callId) this.forceEndCall(connection);
        }, 0);
    }
    private get ledger() {
        return this.ledgerInstance ??= new TurnLedger(
            this.ctx.storage.sql, Date.now, previewTurnLimit(this.env.PREVIEW_TURN_LIMIT, this.dentalEnabled)
        );
    }
    private expiry(connection: Connection) {
        const state = connection.state as {
            expiresAt?: number;
            sessionKeyId?: string;
        } | null;
        return state?.sessionKeyId === this.env.SESSION_KEY_ID ? state.expiresAt ?? 0 : 0;
    }
    private logChatDelivery(requestId: unknown, outcome: string, detail?: string) {
        const mode = this.dentalPreviewMode();
        if (!this.dentalEnabled || mode !== "scripted" && mode !== "local-qwen" && mode !== "local-qwen-semantic") return;
        const id = typeof requestId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId)
            ? requestId : undefined;
        console.info("loopp.chat_delivery " + JSON.stringify({ at: new Date().toISOString(), requestId: id, outcome, detail }));
    }
    private reject(connection: Connection, requestId: unknown, code: string, retryAfterMs?: number, source?: "chat" | "voice") {
        if (source==="voice") this.voiceProgress(connection,"input_rejected",typeof requestId==="string"?requestId:undefined,false);
        connection.send(JSON.stringify({ type: "turn_rejected", requestId, code, retryAfterMs, source }));
    }
    private sendHistory(connection: Connection) {
        const config = supportConfig(this.env.SUPPORT_CONFIG);
        if (this.dentalEnabled) config.dentalPreview = this.dentalPreviewMode();
        if (this.speechIsLocal()) config.localVoice = true;
        if (this.englishOnly) config.englishOnly = true;
        connection.send(JSON.stringify({ type: "support_config", config, diagnosticsAllowed: this.env.SUPPORT_DIAGNOSTICS === "operator",dentalDebugEnabled:this.debugEnabled,voiceDiagnosticsEnabled:this.voiceDiagnosticsEnabled }));
        const dentalOperations=this.dentalEnabled ? this.ctx.storage.sql.exec<{id:string}>("SELECT id FROM loopp_dental_handles ORDER BY rowid DESC LIMIT 3").toArray().map(row=>row.id) : undefined;
        connection.send(JSON.stringify({ type: "history", dentalOperations, connectionCount: [...this.getConnections()].length, expiresAt: this.expiry(connection), revision: this.ledger.revision, messages: this.ledger.messageContext(this.getConversationHistory(40)), knowledgeReviews: this.knowledge.list(), turns: this.ledger.receipts().map(({ request_id, source, status, prepared }) => ({ requestId: request_id, source, status, evidence: prepared ? JSON.parse(prepared) : null })) }));
    }
    private async restoreDentalOperations(connection:Connection) {
        if(!this.dentalEnabled) return;
        try {
            const operations=await (await this.dentalStore(connection)).recentOperations();
            if(this.expiry(connection)<=Date.now()) return;
            for(const item of [...operations].reverse()) {
                this.ctx.storage.sql.exec("INSERT INTO loopp_dental_handles(id) VALUES (?) ON CONFLICT(id) DO NOTHING",item.operation_id);
            }
            if(operations.length) this.securedConnection(connection).send(JSON.stringify({type:"dental_operations",operations}));
        } catch {
            if(this.expiry(connection)>Date.now()) this.securedConnection(connection).send(JSON.stringify({type:"dental_recovery_unavailable"}));
        }
    }
    private publishHistory() {
        for (const connection of this.getConnections())
            if (this.expiry(connection) > Date.now())
                this.sendHistory(connection);
    }
    private endActive(status: "interrupted" | "failed", connection?: Connection, requestId?: string) {
        if (!this.active || (connection && this.active.connectionId !== connection.id) || (requestId && this.active.id !== requestId))
            return;
        this.observer.finish(this.active.id, status, "cancelled");
        this.ledger.finish(this.active.id, status);
        this.active = undefined;
        this.publishHistory();
        this.publishObservations();
    }
    protected async workflow(connection: Connection) {
        if (this.dentalEnabled || this.env.DEMO_WORKFLOW_ENABLED !== "local-only" || !this.env.POLICY_DB || this.expiry(connection) <= Date.now())
            return;
        const actor = (connection.state as {
            actorId?: string;
        } | null)?.actorId;
        if (!actor)
            return;
        const workflow = new DemoWorkflow(this.env.POLICY_DB, actor);
        await workflow.initialize();
        return workflow;
    }
    private async sendWorkflow(connection: Connection) {
        try {
            const workflow = await this.workflow(connection);
            if (!workflow)
                return;
            const state = await workflow.snapshot();
            if (this.expiry(connection) > Date.now())
                connection.send(JSON.stringify({ type: "workflow", ...state }));
        }
        catch {
            if (this.expiry(connection) > Date.now())
                connection.send(JSON.stringify({ type: "workflow_unavailable" }));
        }
    }
    private toolEmitter(connection: Connection, requestId: string, events: ToolEvent[]) {
        return (event: ToolEvent) => {
            events.push(event);
            this.debugStep(requestId,"tool",event);
            this.observer.tool(requestId, event);
            this.publishObservations();
            if (this.active?.id === requestId)
                this.ledger.prepare(requestId, { kind: this.dentalEnabled ? "dental_running" : "workflow_running", toolEvents: events, nextContext: this.ledger.context });
            if (this.expiry(connection) > Date.now())
                sessionConnection(connection, Date.now, this.env.SESSION_KEY_ID).send(JSON.stringify(event));
        };
    }
    private async confirmAction(connection: Connection, message: Record<string, unknown>) {
        if (message.confirmed !== true || typeof message.proposalId !== "string" || typeof message.requestId !== "string")
            return this.reject(connection, message.requestId, "explicit_confirmation_required");
        if (this.speaker)
            return this.reject(connection, message.requestId, "end_call_before_confirmation");
        const input = "[Review button] Confirm simulated action " + message.proposalId;
        const admission = this.ledger.reserve(message.requestId, "chat", input, { read: false });
        if (admission.kind === "duplicate") {
            this.sendHistory(connection);
            await this.sendWorkflow(connection);
            return;
        }
        if (admission.kind !== "accepted")
            return this.reject(connection, message.requestId, admission.kind);
        this.active = { id: message.requestId, connectionId: connection.id };
        this.observer.begin(message.requestId, "action", this.simulatedProvider());
        this.observer.update(message.requestId, row => { row.proposalId = message.proposalId as string; });
        this.saveMessage("user", input);
        try {
            const workflow = await this.workflow(connection);
            if (!workflow)
                throw Error("Workflow unavailable");
            const toolEvents: ToolEvent[] = [];
            const tools = createWorkflowTools(workflow, { requestId: message.requestId, capability: "confirmation", emit: this.toolEmitter(connection, message.requestId, toolEvents) });
            const result = await tools.execute_simulated_action.execute({ proposalId: message.proposalId, requestId: message.requestId, confirmed: true });
            // A D1 commit survives a disconnected client. Reconnect reads its receipt;
            // disconnect/voice cancellation must never be described as a rollback.
            if (this.active?.id === message.requestId) {
                const failure = /unknown|reconcile_required/.test(result.status) ? "outcome_unknown" : undefined;
                this.ledger.prepare(message.requestId, { kind: "action_receipt", result, failure, toolEvents, meter: workflow.meter, nextContext: this.ledger.context });
                this.saveMessage("assistant", workflowText(result));
            }
        }
        catch {
            if (this.active?.id === message.requestId) {
                this.ledger.prepare(message.requestId, { kind: "action_unknown", failure: "outcome_unknown", nextContext: this.ledger.context });
                this.saveMessage("assistant", "The simulated action outcome is unavailable. Reconnect to read the saved receipt before trying again.");
            }
        }
        await this.sendWorkflow(connection);
    }
    private async confirmKnowledgeHandoff(connection: Connection, message: Record<string, unknown>) {
        if (message.confirmed !== true || typeof message.proposalId !== "string" || typeof message.requestId !== "string")
            return this.reject(connection, message.requestId, "explicit_confirmation_required");
        if (this.speaker)
            return this.reject(connection, message.requestId, "end_call_before_confirmation");
        const input = "[Review button] Request demo knowledge review " + message.proposalId;
        const admission = this.ledger.reserve(message.requestId, "chat", input, { read: false });
        if (admission.kind === "duplicate") {
            this.sendHistory(connection);
            return;
        }
        if (admission.kind !== "accepted")
            return this.reject(connection, message.requestId, admission.kind);
        this.active = { id: message.requestId, connectionId: connection.id };
        this.observer.begin(message.requestId, "action", this.simulatedProvider());
        this.observer.update(message.requestId, row => { row.proposalId = message.proposalId as string; });
        this.saveMessage("user", input);
        try {
            const result = this.knowledge.confirm(message.proposalId, message.requestId, true);
            this.ledger.prepare(message.requestId, { kind: "knowledge_handoff_receipt", result, nextContext: this.ledger.context });
            this.saveMessage("assistant", "review" in result && result.review?.ticketId ? "Demo human-review ticket " + result.review.ticketId + " is queued with the original question, clarification and verification summary. No real person has been contacted." : "No new demo ticket was queued: " + result.status.replaceAll("_", " ") + ". Request a fresh review if needed.");
        }
        catch {
            this.ledger.prepare(message.requestId, { kind: "knowledge_handoff_unknown", failure: "outcome_unknown", nextContext: this.ledger.context });
            this.saveMessage("assistant", "The demo ticket outcome is unverified. Reconnect and read saved review status before another submission.");
        }
    }
    private async *streamVerifiedAnswer(result: Awaited<ReturnType<typeof answerPolicy>>, context: VoiceTurnContext, id: string, nextContext: ConversationContext, deadline: number) {
        const verified: import("./policy/chunks").PolicyChunk[] = [];
        try {
            for await (const text of streamPolicySources(this.policyDatabase(), result.selected, context.signal, { deadline, verified: chunk => verified.push(chunk) })) {
                if (context.signal.aborted || this.active?.id !== id)
                    throw new DOMException("Interrupted", "AbortError");
                this.ledger.prepare(id, { kind: "policy_stream", sources: verified, usage: result.usage, meter: result.meter, nextContext: this.ledger.context });
                yield text;
            }
            if (context.signal.aborted || this.active?.id !== id || !this.ledger.prepare(id, { kind: "answer", sources: verified, nextContext, usage: result.usage, meter: result.meter }))
                throw new DOMException("Interrupted", "AbortError");
        }
        catch (error) {
            if (context.signal.aborted || this.active?.id !== id) {
                this.endActive("interrupted", context.connection, id);
                throw error;
            }
            const code = failureCode(error);
            this.observer.finish(id, "failed", code);
            this.publishObservations();
            this.ledger.prepare(id, { kind: "read_failure", failure: code, sources: verified, nextContext: this.ledger.context });
            yield (verified.length ? "\n\n" : "") + recoveryText(code);
        }
    }
    async beforeCallStart(connection: Connection) {
        const attempt = Symbol();
        this.voiceAdmissions.set(connection.id, attempt);
        const blocked = await this.voiceServiceReady() ? await this.budgetBlock("voice") : "local_speech_unavailable";
        if (this.voiceAdmissions.get(connection.id) !== attempt) return false;
        this.voiceAdmissions.delete(connection.id);
        if (this.expiry(connection) <= Date.now()) return false;
        if (blocked) {
            connection.send(JSON.stringify({ type: "voice_admission_rejected", code: blocked }));
            return false;
        }
        if (this.speaker || this.active) {
            connection.send(JSON.stringify({type:"voice_admission_rejected",code:"busy"}));
            return false;
        }
        const calls = this.ctx.storage.sql.exec<{
            count: number;
        }>("SELECT count FROM loopp_budget WHERE id = 1").toArray()[0]?.count ?? 0;
        const lifetimeLimit=previewVoiceStartLimit(this.env.PREVIEW_VOICE_START_LIMIT);
        if (lifetimeLimit!==null && calls >= lifetimeLimit) {
            connection.send(JSON.stringify({type:"voice_admission_rejected",code:"call_allowance"}));
            return false;
        }
        this.ctx.storage.sql.exec("UPDATE loopp_budget SET count = count + 1 WHERE id = 1");
        this.speaker = connection.id;
        return true;
    }
    async onConnect(connection: Connection, context: ConnectionContext) {
        const cookieName = supportCookieName(supportBasePath(this.env.SUPPORT_BASE_PATH));
        const authenticated = await authenticatedSession(context.request, this.env.SESSION_SIGNING_KEY, cookieName);
        if (!authenticated) {
            connection.close(1008, "Unauthorized");
            return;
        }
        const isolated=this.dentalEnabled && this.env.DENTAL_ISOLATED_DEMO==="true";
        const dentalPatientId=!this.dentalEnabled?undefined:isolated
            ? await demoPatient(context.request,this.env.SESSION_SIGNING_KEY) : this.dentalPatientForConnection(context.request);
        if (isolated && !dentalPatientId) {connection.close(1008,"Unauthorized");return;}
        const zoneCookie=context.request.headers.get("Cookie")?.match(/(?:^|;\s*)loopp_zone=([\w%/+.-]{1,100})(?:;|$)/)?.[1];
        const viewerZone=validZone(zoneCookie?.replace(/%2F/gi,"/").replace(/%2B/gi,"+"));
        connection.setState({ viewerZone,...connection.state, dentalPatientId, actorId: authenticated.id, sessionKeyId: this.env.SESSION_KEY_ID, expiresAt: authenticated.expiresAt });
        if (isolated) {
            try { await this.dentalStore(connection); }
            catch { connection.close(1008,"Session unavailable");return; }
        }
        const scheduled = await this.schedule(new Date(Math.ceil(authenticated.expiresAt / 1000) * 1000), "expireConnection", { connectionId: connection.id }, { idempotent: true, retry: { maxAttempts: 1 } });
        connection.setState({ ...connection.state, dentalPatientId, actorId: authenticated.id, sessionKeyId: this.env.SESSION_KEY_ID, expiresAt: authenticated.expiresAt, expiryScheduleId: scheduled.id });
        this.sendHistory(connection);
        this.publishObservations();
        await this.sendWorkflow(connection);
        await this.restoreDentalOperations(connection);
    }
    expireConnection(payload: {
        connectionId: string;
    }) {
        const connection = [...this.getConnections()].find(candidate => candidate.id === payload.connectionId);
        if (connection && this.expiry(connection) <= Date.now()) {
            connection.send(JSON.stringify({ type: "session_expired" }));
            connection.close(1008, "Session expired");
        }
    }
    onStart() {
        this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS loopp_budget (id INTEGER PRIMARY KEY, count INTEGER, turns INTEGER)");
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO loopp_budget VALUES (1, 0, 0)");
        if(this.dentalEnabled) this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS loopp_dental_handles (id TEXT PRIMARY KEY)");
        if(this.voiceDiagnosticsEnabled) this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS loopp_voice_progress (seq INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL, stage TEXT NOT NULL, request_id TEXT, observed_at TEXT NOT NULL)");
        this.ledger.recover();
        this.observer.recover();
    }
    async onCallStart(connection: Connection) {
        console.info("loopp.voice_start", JSON.stringify({ connectionId: connection.id, stage: "speech_ready" }));
        this.voiceProgress(connection,"speech_ready",undefined,false);
        const callId = this.observer.callStart(this.speechIsLocal());
        this.speechCallId = callId;
        this.publishObservations();
        const durationMs = previewCallMilliseconds(this.env.PREVIEW_CALL_SECONDS, this.speechIsLocal());
        this.callTimer = setTimeout(() => {
            if (this.speechCallId !== callId || this.speaker !== connection.id) return;
            try {
                connection.send(JSON.stringify({ type: "voice_call_timeout", durationMs }));
            } finally {
                this.forceEndCall(connection);
            }
        }, durationMs);
        connection.send(JSON.stringify({ type: "voice_call_window", durationMs }));
        if (this.speaker !== connection.id || this.active || this.expiry(connection) <= Date.now()) return;
        // The SDK calls this hook after its transcriber is ready. Its speak
        // pipeline uses the same playback queue and interrupt controller.
        connection.send(JSON.stringify({ type: "voice_greeting", text:this.greeting }));
        try {
            await this.speak(connection, this.greeting);
        } catch {
            this.greetingUnavailable(connection);
        }
        this.finishBudgetedVoice();
    }
    private greetingUnavailable(connection: Connection) {
        if (this.speaker === connection.id && !this.active && this.expiry(connection) > Date.now())
            connection.send(JSON.stringify({ type: "voice_greeting_unavailable" }));
    }
    onCallEnd(connection: Connection) {
        // The SDK also invokes this hook for rejected starts from another tab.
        // Only the actual speaker owns the shared timer, observation and guard.
        if (this.speaker !== connection.id) return;
        this.clearVoiceInputLoss(connection.id);
        if (this.speechCallId)
            this.observer.callEnd(this.speechCallId);
        this.speechCallId = undefined;
        this.publishObservations();
        clearTimeout(this.callTimer);
        this.replyContexts.delete(connection.id);
        this.speaker = null;
        this.speechInputs.delete(connection.id);
        this.voiceBudgetStop = undefined;
        this.endActive("interrupted", connection);
    }
    onClose(connection: Connection) {
        if (this.voiceAttempts.has(connection.id)) this.voiceProgress(connection,"connection_closed",undefined,false);
        this.voiceAttempts.delete(connection.id);
        this.clearVoiceInputLoss(connection.id);
        this.speechInputs.delete(connection.id);
        this.voiceAdmissions.delete(connection.id);
        this.replyContexts.delete(connection.id);
        if (this.speaker === connection.id) {
            if (this.speechCallId)
                this.observer.callEnd(this.speechCallId);
            this.speechCallId = undefined;
            clearTimeout(this.callTimer);
            this.speaker = null;
            this.voiceBudgetStop = undefined;
        }
        const schedule = (connection.state as {
            expiryScheduleId?: string;
        } | null)?.expiryScheduleId;
        if (schedule)
            void this.cancelSchedule(schedule);
        this.endActive("interrupted", connection);
    }
    onInterrupt(connection: Connection) { this.debugStep(this.active?.id ?? this.speechCallId ?? "call","interrupt",{}); this.endActive("interrupted", connection); }
    afterTranscribe(transcript: string, connection: Connection) {
        if (this.expiry(connection) <= Date.now())
            return null;
        this.voiceProgress(connection,"transcript_final");
        if (this.englishOnly && containsJapaneseScript(transcript)) {
            this.speechInputs.delete(connection.id);
            this.reject(connection, crypto.randomUUID(), "english_only", undefined, "voice");
            return null;
        }
        if (this.active?.connectionId === connection.id && this.active.signal?.aborted)
            this.endActive("interrupted", connection);
        const dentalInput=this.dentalEnabled ? this.speechInputs.get(connection.id) ?? this.beginDentalInput(connection) : undefined;
        this.speechInputs.delete(connection.id);
        if (!this.dentalEnabled && isIncompleteVoiceInput(transcript)) {
            connection.send(JSON.stringify({ type: "voice_input_incomplete" }));
            return null;
        }
        const id = crypto.randomUUID();
        const admission = this.ledger.reserve(id, "voice", transcript);
        if (admission.kind !== "accepted") {
            this.reject(connection, id, admission.kind, "retryAfterMs" in admission ? admission.retryAfterMs : undefined, "voice");
            return null;
        }
        this.active = { id, connectionId: connection.id, dentalInput };
        this.observer.begin(id, "voice", this.simulatedProvider());
        this.observer.update(id,turn=>{turn.speechBackend=this.speechIsLocal()?"local":this.simulatedProvider()?"fixture":"cloudflare";});
        this.voiceProgress(connection,"input_accepted",id,false);
        connection.send(JSON.stringify({ type: "turn_ack", requestId: id, status: "pending", source: "voice" }));
        return transcript;
    }
    beforeSynthesize(text: string, connection: Connection) {
        if(this.recordingVoiceTiming && /^Available cleanings:\s*1\.$/.test(text.trim())) return "";
        const spoken = spokenPolicyText(text), context = this.replyContexts.get(connection.id);
        if (spoken && context && this.active?.id === context.requestId)
            this.synthesisTickets.enqueue(context.requestId, context.signal, spoken);
        return spoken;
    }
    afterSynthesize(audio: ArrayBuffer | null, text: string, connection: Connection) {
        if (text === this.greeting && !audio?.byteLength) this.greetingUnavailable(connection);
        return audio;
    }
    saveMessage(role: "user" | "assistant", text: string) {
        const active = this.active;
        if (role === "assistant" && !active)
            return;
        if (role === "assistant" && active && (this.ledger.receipt(active.id)?.status !== "pending" || active.signal?.aborted))
            return;
        this.ctx.storage.transactionSync(() => {
            super.saveMessage(role, text);
            if (active) this.debugStep(active.id,role,text);
            if (active) this.ledger.recordMessage(role, text, active.id, this.ledger.receipt(active.id)?.source ?? "chat");
            if (this.dentalEnabled) {
                if (!active) this.ledger.recordMessage(role,text,crypto.randomUUID(),this.speaker ? "voice" : "chat");
                this.ledger.appendDentalTranscript();
            }
            this.ledger.bump();
            if (role === "assistant" && active) {
                const prepared = this.ledger.receipt(active.id)?.prepared;
                const context = prepared ? (JSON.parse(prepared) as {
                    nextContext?: ConversationContext;
                }).nextContext : undefined;
                const failure = prepared ? (JSON.parse(prepared) as {
                    failure?: import("./observability").FailureCode;
                }).failure : undefined;
                const completed=this.ledger.finish(active.id, failure ? "failed" : "completed", context);
                if (completed && !failure && active.dentalProposal) {
                    const proposal=active.dentalProposal;
                    this.ledger.recordCompletedDentalOffer(active.id,proposal.proposal_id,proposal.proposal_revision);
                }
                this.observer.finish(active.id, failure === "outcome_unknown" ? "outcome_unknown" : failure ? "failed" : "completed", failure);
            }
        });
        if (role === "assistant" && active) {
            if(active.dentalProposal && this.dentalInstance && this.ledger.receipt(active.id)?.status==="completed") {
                const proposal=active.dentalProposal;
                // The SDK has sent and saved the complete response. A partially interrupted offer cannot be confirmed.
                this.dentalPresentation=this.dentalInstance.ready.then(store=>store.markPresented(proposal.proposal_id,proposal.proposal_revision,proposal.eventId)).catch(()=>{});
                this.ctx.waitUntil(this.dentalPresentation);
            }
            this.active = undefined;
        }
        this.publishObservations();
        this.publishHistory();
        if (role === "assistant" && active) this.finishBudgetedVoice(active.id);
    }
    async onTurn(transcript: string, context: VoiceTurnContext) {
        const active = this.active;
        if (!active)
            throw Error("No admitted turn");
        this.replyContexts.set(context.connection.id, { requestId: active.id, signal: context.signal });
        try {
            if (this.speaker === context.connection.id) {
                const budget = await new DailyAIBudget(this.env.POLICY_DB, this.env).snapshot();
                if (budget.enforcementEnabled && budget.remainingReservationNeurons < VOICE_REPLY_HEADROOM)
                    throw new DailyAIBudgetError("exhausted", "Insufficient budget for a voice reply");
            }
            return await boundedRead(signal => this.generateTurn(transcript, { ...context, signal }), context.signal);
        }
        catch (error) {
            if (context.signal.aborted) {
                this.endActive("interrupted", context.connection, active.id);
                throw error;
            }
            const code = failureCode(error);
            if (code === "budget_exhausted" && this.speaker === context.connection.id) {
                this.voiceBudgetStop = { requestId: active.id, answerAvailable: false };
            }
            active.signal = context.signal;
            this.observer.finish(active.id, "failed", code);
            this.publishObservations();
            if(this.dentalEnabled) {
                this.ledger.prepare(active.id,{kind:"dental_failure",failure:code,nextContext:this.ledger.context});
                return recoveryText(code);
            }
            const prior=policyContextAfterVoiceRepair(this.ledger.context,()=>this.ledger.receipts());
            const original=prior.policyReview?.question??prior.pendingQuestion??transcript;
            const review=["timeout","service_unavailable","rate_limited","tool_failure"].includes(code)
                ? this.knowledge.offer(active.id,original,original===transcript?"":transcript,"read_failure_"+code,{strategy:"Automated verification did not finish; no new evidence is confirmed",candidateCount:0,verifiedCount:0,rejectedCount:0})
                : undefined;
            this.ledger.prepare(active.id, { kind: "read_failure", failure: code, knowledgeReviewId:review?.id, nextContext: prior });
            return recoveryText(code)+(review?" You can review and explicitly request a demo human handoff. No ticket has been created.":"");
        }
    }
    private async generateTurn(transcript: string, context: VoiceTurnContext) {
        const active = this.active;
        if (!active || active.connectionId !== context.connection.id)
            throw Error("No admitted conversation turn");
        active.signal = context.signal;
        if(this.dentalEnabled) {
            const admitted=active.dentalInput;
            if(!admitted) throw Error("Final event missing");
            const assertCurrent=()=>{
                context.signal.throwIfAborted();
                if(this.active?.id!==active.id || admitted.generation!==this.dentalGeneration || this.expiry(context.connection)<=Date.now())
                    throw new DOMException("Input changed","AbortError");
            };
            assertCurrent();
            const store=await this.dentalStore(context.connection);
            const eventId=await store.finalInput(await admitted.epoch,transcript);
            if (this.ledger.receipt(active.id)?.source==="voice") this.voiceProgress(context.connection,"input_saved",active.id);
            const now=this.dentalNow();
            const day=new Intl.DateTimeFormat("en-CA",{timeZone:defaults.clinic.timezone,year:"numeric",month:"2-digit",day:"2-digit"}).format(now);
            const viewerZone=validZone((context.connection.state as {viewerZone?:string})?.viewerZone);
            const viewerDay=new Intl.DateTimeFormat("en-CA",{timeZone:viewerZone,year:"numeric",month:"2-digit",day:"2-digit"}).format(now);
            const events:ToolEvent[]=[];
            const prior=this.ledger.context;
            const history = this.ledger.dentalMessages(active.id);
            const fastVoice=this.recordingVoiceTiming && this.ledger.receipt(active.id)?.source==="voice";
            return dentalConversation({ai:this.modelBinding(active.id),store,eventId,text:transcript,today:viewerDay,viewerZone,requestId:active.id,history,availabilityFirst:fastVoice,
                resolveIntent:async (turn,signal)=>{
                    assertCurrent();
                    const stages:Parameters<typeof recordingInference>[0]=[];
                    const intent=await interpretDentalTurn(this.modelBinding(active.id), {
                        ...turn,conversationMarkdown:this.ledger.dentalTranscript()
                    },signal,this.dentalUsesDeepSeek,fastVoice?recordingInference(stages):undefined);
                    if(fastVoice)this.debugStep(active.id,"recording inference stages",stages);
                    this.debugStep(active.id,"parsed model intent",intent);
                    assertCurrent();
                    return intent;
                },
                trace:(stage,detail)=>this.debugStep(active.id,stage,detail),
                previousCompletedReply:this.ledger.latestCompletedReply(),
                previousCompletedOffer:this.ledger.previousCompletedDentalOffer(active.id),
                deepSeek:this.dentalUsesDeepSeek,
                state:prior.dental ?? {},signal:context.signal,assertCurrent,
                retrieve:async (query,plan,topic)=>this.dentalPolicy(query,plan,day,topic,active.id,await store.activeRules()),
                publish:this.toolEmitter(context.connection,active.id,events),
                registered:operationId=>{
                    this.ctx.storage.sql.exec("INSERT INTO loopp_dental_handles(id) VALUES (?) ON CONFLICT(id) DO NOTHING",operationId);
                    this.securedConnection(context.connection).send(JSON.stringify({type:"dental_operation_registered",operationId}));
                },
                save:({state,sources,proposal,failure})=>{
                    if(this.active?.id!==active.id) return;
                    this.ledger.prepare(active.id,{kind:"dental",sources,toolEvents:events,failure,nextContext:{dental:state}});
                    active.dentalProposal=proposal ? {...proposal,eventId} : undefined;
                }
            });
        }
        const voice = this.ledger.receipt(active.id)?.source === "voice";
        const policyContext = policyContextAfterVoiceRepair(this.ledger.context,()=>this.ledger.receipts());
        const help = supportHelp(transcript, { workflowEnabled: this.env.DEMO_WORKFLOW_ENABLED === "local-only", voice });
        const unclearRecall = voice && isExactPolicyRecall(transcript) &&
            (!!policyContext.policyReview || !!policyContext.pendingQuestion || policyContext.lastSources?.length !== 1);
        if (help || unclearRecall) {
            const answer = help?.answer ?? (isBarePolicyDeadline(transcript)
                ? "Which deadline do you mean? Tell me the policy or situation."
                : "Which part would you like me to repeat? You can also ask a new question.");
            if (context.signal.aborted || !this.ledger.prepare(active.id, {
                kind: "service_help", helpKind: help?.kind ?? "repeat_guidance", sources: [], nextContext: policyContext
            }))
                throw new DOMException("Interrupted","AbortError");
            return answer;
        }
        const observedAI = this.modelBinding(active.id);
        if (this.env.POLICY_DB) {
            try {
                if (this.env.DEMO_WORKFLOW_ENABLED === "local-only" && isWorkflowQuestion(transcript) && !(policyContext.policyReview && !extractReferences(transcript))) {
                    const workflow = await this.workflow(context.connection);
                    if (!workflow)
                        throw Error("Workflow unavailable");
                    const toolEvents: ToolEvent[] = [];
                    const result = await reviewWorkflowTurn(observedAI, workflow, transcript, context.signal, { requestId: active.id, emit: this.toolEmitter(context.connection, active.id, toolEvents), onStepUsage: (step, usage) => {
                            if (this.expiry(context.connection) > Date.now())
                                sessionConnection(context.connection, Date.now, this.env.SESSION_KEY_ID).send(JSON.stringify({ type: "workflow_model_step", requestId: active.id, step, usage }));
                        } });
                    if (context.signal.aborted)
                        throw new DOMException("Interrupted", "AbortError");
                    if (!this.ledger.prepare(active.id, { kind: "workflow_review", result: result.review, toolEvents, meter: workflow.meter, usage: result.usage, nextContext: this.ledger.context }))
                        throw new DOMException("Interrupted", "AbortError");
                    context.connection.send(JSON.stringify({ type: "workflow_trace", requestId: active.id, trace: result.review.trace, status: result.review.status }));
                    if (result.usage)
                        context.connection.send(JSON.stringify({ type: "model_usage", requestId: active.id, kind: "workflow_review", usage: result.usage }));
                    await this.sendWorkflow(context.connection);
                    return result.answer;
                }
                const state = policyContext, deadline = Date.now() + 20000;
                const env = { ...this.env, AI: observedAI, POLICY_DB: this.policyDatabase() };
                const result = await answerPolicy(env, transcript, this.policySearchMode(), context.signal, { state, messages: context.messages });
                if (context.signal.aborted)
                    throw new DOMException("Interrupted", "AbortError");
                const decision = policyDecision(result as PolicySelection, state, transcript);
                let checks;
                if (decision.kind !== "answer") {
                    checks = await checkInsufficientKnowledge(env, result as PolicySelection, context.signal, deadline);
                    if (result.kind === "clarification")
                        for (const option of result.options ?? [])
                            await verifyPolicySource(env.POLICY_DB, option, context.signal, deadline);
                }
                if (context.signal.aborted)
                    throw new DOMException("Interrupted", "AbortError");
                if (decision.kind === "answer") {
                    context.connection.send(JSON.stringify({ type: "model_usage", requestId: active.id, usage: result.usage, kind: "answer" }));
                    return this.streamVerifiedAnswer(result, context, active.id, decision.nextContext, deadline);
                }
                const review = decision.kind === "escalation" ? this.knowledge.offer(active.id, decision.episode.question, transcript, result.kind === "clarification" ? "ambiguity_remains_after_clarification" : "no_supported_answer_after_clarification", checks!) : undefined;
                if (!this.ledger.prepare(active.id, { kind: decision.kind, sources: [], options: ("options" in result ? result.options : []) ?? [], knowledgeReviewId: review?.id, knowledgeChecks: checks, nextContext: decision.nextContext, usage: result.usage, meter: result.meter }))
                    throw new DOMException("Interrupted", "AbortError");
                context.connection.send(JSON.stringify({ type: "model_usage", requestId: active.id, usage: result.usage, kind: decision.kind }));
                return decision.answer;
            }
            catch (error) {
                // The outer read boundary persists the failure and returns a safe reply.
                throw error;
            }
        }
        // Missing authoritative storage never falls back to a fixture or generic model answer.
        this.ledger.prepare(active.id, { kind: "unavailable", nextContext: this.ledger.context });
        return "The policy knowledge service is not configured. I cannot verify business facts or perform an action. Please ask support to review your request.";
    }
}
export default {
    async fetch(incoming: Request, env: Env) {
        let base: string;
        try {
            base = supportBasePath(env.SUPPORT_BASE_PATH);
        } catch {
            return new Response("Support routing is not configured", { status: 503 });
        }
        const request = supportRoute(incoming, base);
        if (!request) return new Response("Not found", { status: 404 });
        const url = new URL(request.url);
        const cookieName = supportCookieName(base);
        if (!env.TEST_ACCESS_KEY || !env.SESSION_SIGNING_KEY || env.SESSION_SIGNING_KEY === env.TEST_ACCESS_KEY || !env.SESSION_KEY_ID)
            return new Response("Access is not configured", { status: 503 });
        if (url.pathname === "/api/login" && request.method === "POST") {
            if (request.headers.get("Origin") !== url.origin)
                return new Response("Forbidden", { status: 403 });
            const bytes = await readCredentialBytes(request, 256);
            if (!bytes)
                return new Response("Too large", { status: 413 });
            const supplied = new TextDecoder().decode(bytes);
            if (supplied.length > 128 || supplied !== env.TEST_ACCESS_KEY)
                return new Response("Access code was not accepted", { status: 401 });
            const id = crypto.randomUUID();
            const expires = String(Date.now() + 30 * 60000);
            const token = id + "." + expires + "." + await signature(sessionPayload(id, expires, cookieName), env.SESSION_SIGNING_KEY);
            const headers = new Headers({ "Set-Cookie": cookieName + "=" + token + "; HttpOnly; SameSite=Strict; Path=" + (base ? base + "/" : "/") + "; Max-Age=1800" + (url.protocol === "https:" ? "; Secure" : ""), "Cache-Control": "no-store" });
            if (env.DENTAL_BOOKING_ENABLED==="true" && env.DENTAL_ISOLATED_DEMO==="true") {
                if (!env.POLICY_DB || base) return new Response("Demo login unavailable",{status:503});
                try { headers.append("Set-Cookie",await demoPatientCookie(request,env.SESSION_SIGNING_KEY,env.POLICY_DB)); }
                catch { return new Response("Demo login unavailable",{status:503}); }
            }
            return Response.json({ id }, { headers });
        }
        const id = await session(request, env.SESSION_SIGNING_KEY, cookieName);
        if (!id)
            return new Response("Unauthorized", { status: 401 });
        if (url.pathname === "/api/activity-access") {
            const headers = {"Cache-Control":"no-store"};
            if (request.method !== "POST") return new Response(null, {status:405,headers});
            if (request.headers.get("Origin") !== url.origin || !env.DEMO_RESET_CODE)
                return new Response(null, {status:403,headers});
            const bytes = await readCredentialBytes(request, 128);
            if (!bytes) return new Response(null, {status:413,headers});
            if (new TextDecoder().decode(bytes) !== env.DEMO_RESET_CODE)
                return new Response(null, {status:403,headers});
            const expires = Date.now() + 5 * 60_000;
            const proof = await signature("activity:"+id+":"+expires, env.SESSION_SIGNING_KEY);
            return Response.json({expires,proof}, {headers});
        }
        if (url.pathname.startsWith("/api/voice-lab/")) {
            if (env.VOICE_LAB_CLOUDFLARE !== "local-only" || url.hostname !== "127.0.0.1")
                return new Response("Not found", { status: 404 });
            if (request.headers.get("Origin") !== url.origin)
                return new Response("Forbidden", { status: 403 });
            return voiceLabCloud(request, budgetedAI(env.AI, env.POLICY_DB, { ...env, AI_BUDGET_ENFORCEMENT: "on" }));
        }
        env = { ...env, AI: budgetedAI(env.AI, env.POLICY_DB, env) };
        if (url.pathname === "/api/ai-budget") {
            if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
            try {
                const budget=await new DailyAIBudget(env.POLICY_DB, env).snapshot();
                const availability = budgetAvailability(budget, env.PREVIEW_CALL_SECONDS);
                return Response.json(env.SUPPORT_DIAGNOSTICS==="operator"?{...budget,...availability}:{publicOnly:true,...availability}, { headers: { "Cache-Control": "no-store" } });
            }
            catch { return new Response("AI budget status unavailable", { status: 503 }); }
        }
        if (url.pathname === "/api/demo-workflow") {
            if (env.DENTAL_BOOKING_ENABLED === "true" || env.DEMO_WORKFLOW_ENABLED !== "local-only" || url.hostname !== "127.0.0.1" || !env.POLICY_DB)
                return new Response("Not found", { status: 404 });
            try {
                return await workflowHTTP(request, env.POLICY_DB, id);
            }
            catch {
                return new Response("Workflow unavailable; reconcile saved receipts before retrying", { status: 503 });
            }
        }
        if (url.pathname === "/api/gemini-live") {
            if(env.DENTAL_BOOKING_ENABLED === "true") return new Response("Not found",{status:404});
            if (url.hostname !== "127.0.0.1" || request.headers.get("Origin") !== url.origin)
                return new Response("Forbidden", { status: 403 });
            if (!env.GEMINI_API_KEY)
                return new Response("Gemini Live is not configured", { status: 503 });
            return openGeminiLive(request, env.GEMINI_API_KEY);
        }
        if (url.pathname === "/api/session") {
            if (env.DENTAL_BOOKING_ENABLED==="true" && env.DENTAL_ISOLATED_DEMO==="true" && !await demoPatient(request,env.SESSION_SIGNING_KEY))
                return new Response("Unauthorized",{status:401,headers:{"Cache-Control":"no-store"}});
            return Response.json({ id }, { headers: { "Cache-Control": "no-store" } });
        }
        if (url.pathname.startsWith("/api/policies/") || url.pathname.startsWith("/api/policy-sources/")) {
            if (!env.POLICY_DB)
                return new Response("Policy storage is not configured", { status: 503 });
            try {
                return await policyHTTP(request, { ...env, POLICY_DB: env.POLICY_DB });
            }
            catch (error) {
                const budget = aiBudgetError(error);
                if (budget) return Response.json({ error: "application_ai_budget", reason: budget.code }, { status: budget.statusCode, headers: { "Cache-Control": "no-store" } });
                return new Response("Policy service is unavailable; no answer was asserted", { status: 503 });
            }
        }
        if (url.pathname.startsWith("/agents/")) {
            if (request.headers.get("Origin") !== url.origin)
                return new Response("Forbidden", { status: 403 });
            if (url.pathname !== "/agents/my-voice-agent/" + id)
                return new Response("Forbidden", { status: 403 });
            return await routeAgentRequest(request, env) ?? new Response("Not found", { status: 404 });
        }
        return new Response("Not found", { status: 404 });
    }
} satisfies ExportedHandler<Env>;
