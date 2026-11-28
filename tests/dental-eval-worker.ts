// Offline browser/Worker verification only. Wrangler's production entry never imports this module.
import handler, { MyVoiceAgent as ProductionAgent } from "../src/server.ts";
import { DentalVoiceFixture } from "./helpers/dental-voice-fixture.ts";
import { LocalDentalVoice } from "./helpers/local-dental-voice.ts";
import { calendarPreview } from "./helpers/dental-calendar-preview.ts";
import type { Connection } from "agents";
import config from "../fixtures/dental/clinic_config.json" with { type: "json" };

type BaseEnv = Parameters<typeof handler.fetch>[1] & {
  LOCAL_QWEN_URL?: string; LOCAL_QWEN_KEY?: string;
  LOCAL_BGE_URL?: string; LOCAL_BGE_KEY?: string;
  LOCAL_SPEECH_URL?: string;
  DENTAL_PREVIEW_CLOCK?: "system" | "fixture";
  DENTAL_CALENDAR_PREVIEW?: string;
  DENTAL_CONCURRENCY_PREVIEW?: string;
};

function secondaryPatient(env: BaseEnv, hostname: string) {
  return env.DENTAL_CONCURRENCY_PREVIEW === "true" && hostname === "localhost" ? "pat_demo_general_01" : undefined;
}

function previewClock(env: BaseEnv) {
  const mode = env.DENTAL_PREVIEW_CLOCK ?? (env.LOCAL_QWEN_URL ? "system" : "fixture");
  return () => mode === "fixture" ? new Date(config.clock.fixture_now) : new Date();
}

function fixtureEmbedding(text: string) {
  const vector = Array<number>(384).fill(0);
  for (const token of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let hash = 5381;
    for (const ch of token) hash = ((hash * 33) ^ ch.charCodeAt(0)) >>> 0;
    vector[hash % vector.length]++;
  }
  const length = Math.hypot(...vector) || 1;
  return vector.map(value => value / length);
}
type PlannerProbe = { blocked:boolean; calls:number };
function simulatedAI(probe?:PlannerProbe): Ai {
  return {
    async run(model: string, input: { text?: string[]; messages?: { role: string; content: string }[] }) {
      if (model.includes("/bge-")) return { data: (input.text || []).map(fixtureEmbedding) };
      if (!model.includes("/qwen")) throw Error("Unexpected offline fixture model");
      const message = input.messages?.find(item => item.role === "user");
      if (!message) throw Error("Missing test planner prompt");
      const event = JSON.parse(message.content);
      if (probe && !event.final_user_event_id && event.task !== "verify_dental_policy") {
        probe.calls++;
        if (probe.blocked) throw new DOMException("Fixture planner is offline", "TimeoutError");
      }
      const text = (event.text ?? "").trim().toLowerCase().replace(/[.!?]+$/, "");
      const option = /^option ([1-3])$/.exec(text);
      let answer: object;
      if (event.task === "verify_dental_policy") {
        const source = event.sources.find((item: { policy: string }) => item.policy.startsWith("POL-MEMBERSHIP-"));
        answer = source ? {
          assessment: "SUPPORTED",
          allowed_claims: [{ claim_key: "booking_window",
            statement: "Your scheduling window runs from " + event.confirmedScheduling.earliest + " through " +
              event.confirmedScheduling.latest + ", inclusive.",
            source_refs: [source.ref] }],
          blocked_claims: [], reason_codes: [], clarification_question: null,
          recommended_next_step: "answer_supported", booking_evidence_complete: false
        } : {
          assessment: "UNSUPPORTED", allowed_claims: [], blocked_claims: [],
          reason_codes: ["MISSING_SOURCE"], clarification_question: null,
          recommended_next_step: "escalate", booking_evidence_complete: false
        };
      } else if (text === "can you cancel my cleaning" || text === "do you take dental insurance") {
        answer = { intent: "boundary", boundaryReason: text.startsWith("can you cancel") ? "appointment_change" : "insurance_payment" };
      } else if (event.text === "Fixture: inject one planner timeout.") {
        throw new DOMException("Injected fixture deadline", "TimeoutError");
      } else if (event.text === "Fixture: inject one upstream 429.") {
        throw Object.assign(new Error("Injected upstream limit"), {status:429});
      } else if (event.text === "Fixture: fail the booking-policy tool.") {
        answer = { intent: "policy", topic: "booking" };
      } else if (event.final_user_event_id) {
        await new Promise(resolve => setTimeout(resolve, 250));
        answer = {
          decision: "AFFIRM_CURRENT", final_user_event_id: event.final_user_event_id,
          proposal_id: event.proposal_id, proposal_revision: event.proposal_revision,
          amendments: [], clarification_question: null, reason_code: "CLEAR_CURRENT_ACCEPTANCE"
        };
      } else if (event.text === "Can I book a routine cleaning on December 1 at 2 pm?") {
        answer = { intent: "search", dateFrom: "2026-12-01", dateTo: "2026-12-01", notBefore: "14:00", notAfter: "14:00" };
      } else if (event.text === "Yes, book that appointment." || text.startsWith("yes, book the earlier offer")) {
        // Even a planner that calls a stale reference assent must not commit it.
        answer = { intent: "affirm" };
      } else if (event.text === "Explain the current option before I decide.") {
        answer = { intent: "explain" };
      } else if (event.text === "Actually, make it ten in the morning instead.") {
        answer = { intent: "search", dateFrom:"2026-12-01",notBefore:"10:00",notAfter:"10:00" };
      } else if (option) {
        answer = { intent: "search", option: Number(option[1]) };
      } else if (text === "how far ahead can i book a cleaning" || text === "i want to look up booking window") {
        answer = { intent: "policy", topic: "booking" };
      } else if (["which appointments do i have", "what appointments do i have", "saved appointment"].includes(text)) {
        answer = { intent: "appointments" };
      } else if (["what time is available", "i want 1 pm on next wednesday", "i want 1 pm on next wendesday"].includes(text)) {
        answer = { intent: "clarify", question: "date" };
      } else {
        answer = { intent: "clarify", question: "request" };
      }
      return {
        choices: [{ message: { role: "assistant", content: JSON.stringify(answer) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5 }
      };
    }
  } as unknown as Ai;
}

function simulatedIndex(db: D1Database): Vectorize {
  return {
    async upsert(vectors: { id: string; namespace: string; values: number[] }[]) {
      await db.prepare("CREATE TABLE IF NOT EXISTS fixture_vector_ids (id TEXT PRIMARY KEY, namespace TEXT NOT NULL, embedding TEXT NOT NULL)").run();
      await db.batch(vectors.map(vector => db.prepare("INSERT OR REPLACE INTO fixture_vector_ids VALUES (?,?,?)")
        .bind(vector.id,vector.namespace,JSON.stringify(vector.values))));
      return { mutationId: crypto.randomUUID() };
    },
    async getByIds(ids: string[]) {
      const query = "SELECT id, namespace FROM fixture_vector_ids WHERE id IN (" + ids.map(() => "?").join(",") + ")";
      return (await db.prepare(query).bind(...ids).all()).results;
    },
    async query(embedding: number[], options: { namespace: string; topK: number }) {
      const rows = await db.prepare("SELECT id, embedding FROM fixture_vector_ids WHERE namespace=?")
        .bind(options.namespace).all<{id:string;embedding:string}>();
      const matches = rows.results.map(row => {
        const stored: number[] = JSON.parse(row.embedding);
        return { id: row.id, score: stored.reduce((sum,value,index) => sum + value * embedding[index], 0) };
      }).sort((a,b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0,options.topK);
      return { matches, count: matches.length };
    }
  } as unknown as Vectorize;
}

function localModelConnection(endpoint: string, key: string | undefined) {
  const url = new URL(endpoint);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash || !key)
    throw Error("A keyed loopback llama-server is required for local inference.");
  return async (path: string, body: unknown, signal?: AbortSignal) => {
    const response = await fetch(url.origin + path, {
      method: "POST", redirect: "manual", signal,
      headers: {"Content-Type": "application/json", Authorization: "Bearer " + key},
      body: JSON.stringify(body)
    });
    if (!response.ok) throw Object.assign(new Error("Local llama-server HTTP " + response.status), {status:response.status});
    return response.json();
  };
}

function localQwenAI(endpoint: string, key: string | undefined, bgeEndpoint?: string, bgeKey?: string): Ai {
  const chat = localModelConnection(endpoint, key);
  const embed = bgeEndpoint ? localModelConnection(bgeEndpoint, bgeKey) : undefined;
  return {
    async run(model: string, input: {text?: string[]; messages?: unknown[]; max_tokens?: number}, options?: {signal?: AbortSignal}) {
      try {
        if (model === "@cf/baai/bge-small-en-v1.5") {
          const text = input.text ?? [];
          if (!embed) return {data: text.map(fixtureEmbedding)};
          const result = await embed("/v1/embeddings", {model:"bge-small-en-v1.5-local",input:text}, options?.signal) as {
            data?: {index: number; embedding: number[]}[];
          };
          const rows = result.data?.slice().sort((a,b) => a.index - b.index);
          if (!rows || rows.length !== text.length || rows.some((row,i) => row.index !== i ||
              !Array.isArray(row.embedding) || row.embedding.length !== 384 || !row.embedding.every(Number.isFinite)))
            throw Error("Invalid local BGE embeddings");
          return {data: rows.map(row => {
            const norm = Math.hypot(...row.embedding);
            if (!norm) throw Error("Empty local BGE embedding");
            return row.embedding.map(value => value / norm);
          })};
        }
        if (model !== "@cf/qwen/qwen3.8-27b") throw Error("Local Qwen supports dental text generation only.");
        return await chat("/v1/chat/completions", {model: "qwen3.8-27b-local", messages: input.messages, max_tokens: input.max_tokens,
          temperature: 0, stream: false, chat_template_kwargs: {enable_thinking: false},
          response_format: {type: "json_object"}}, options?.signal);
      } catch (error) {
        console.info("Local Qwen transport failure", error instanceof Error ? error.message : "Connection failed");
        throw error;
      }
    }
  } as unknown as Ai;
}

function offlineBindings(env: BaseEnv, probe?:PlannerProbe) {
  if (!env.POLICY_DB) throw Error("Isolated test database required");
  return { ...env, AI: env.LOCAL_QWEN_URL ? localQwenAI(env.LOCAL_QWEN_URL, env.LOCAL_QWEN_KEY, env.LOCAL_BGE_URL, env.LOCAL_BGE_KEY) : simulatedAI(probe),
    POLICY_INDEX: simulatedIndex(env.POLICY_DB) };
}
export class MyVoiceAgent extends ProductionAgent {
  private readonly localQwen: boolean;
  private readonly localBge: boolean;
  private readonly clock: () => Date;
  private readonly localSpeech?: LocalDentalVoice;
  private readonly concurrencyPreview: boolean;
  private fixtureVoice=new DentalVoiceFixture();
  protected speechProvider(connection:Connection) { return this.localSpeech ?? this.fixtureVoice.provider(connection); }
  constructor(ctx: DurableObjectState, env: BaseEnv) {
    const probe:PlannerProbe={blocked:false,calls:0};
    super(ctx, offlineBindings(env,probe));
    this.localQwen = !!env.LOCAL_QWEN_URL;
    this.concurrencyPreview = env.DENTAL_CONCURRENCY_PREVIEW === "true";
    this.localBge = !!env.LOCAL_BGE_URL;
    this.clock = previewClock(env);
    if (this.localQwen && env.LOCAL_SPEECH_URL) {
      this.localSpeech = new LocalDentalVoice(env.LOCAL_SPEECH_URL, work => ctx.waitUntil(work));
    }
    if (this.localQwen) return;
    this.tts={synthesize:(text,signal)=>this.fixtureVoice.synthesize(text,signal)};
    const receive=this.onMessage.bind(this);
    this.onMessage=(connection,message)=>{
      if(typeof message==="string" && message.length<2000) {
        let input; try { input=JSON.parse(message); } catch { return receive(connection,message); }
        if(input?.type==="dental_fixture_voice") {
          const state=connection.state as {dentalPatientId?:string;expiresAt?:number;sessionKeyId?:string}|null;
          if(!state?.dentalPatientId || state.sessionKeyId!==env.SESSION_KEY_ID || (state.expiresAt??0)<=Date.now() || !env.POLICY_DB) return;
          if(input.action==="disable_planner" || input.action==="planner_status") {
            if(input.action==="disable_planner") probe.blocked=true;
            connection.send(JSON.stringify({type:"dental_fixture_planner",...probe}));
            return;
          }
          return this.fixtureVoice.handle(connection,input,env.POLICY_DB,state.dentalPatientId);
        }
      }
      return receive(connection,message);
    };
  }
  protected simulatedProvider() { return !this.localQwen; }
  protected dentalPreviewMode() {
    if (!this.localQwen) return super.dentalPreviewMode();
    return this.localBge ? "local-qwen-semantic" as const : "local-qwen" as const;
  }
  protected providerModelLabel(model: string) {
    if (!this.localQwen) return model;
    if (model === "@cf/qwen/qwen3.8-27b") return "local:qwen3.8-27b";
    return this.localBge ? "local:bge-small-en-v1.5" : "fixture:policy-embedding";
  }
  async beforeCallStart(connection: Connection) {
    return this.localQwen && !this.localSpeech ? false : super.beforeCallStart(connection);
  }
  protected voiceServiceReady() { return this.localSpeech?.ready() ?? true; }
  protected speechIsLocal() { return !!this.localSpeech; }
  protected synthesizeSpeech(text: string, signal?: AbortSignal) {
    return this.localSpeech ? this.localSpeech.synthesize(text, signal) : super.synthesizeSpeech(text, signal);
  }
  protected dentalNow() {
    return this.clock();
  }
  protected dentalPatientForConnection(request: Request) {
    return this.concurrencyPreview && new URL(request.url).hostname === "localhost"
      ? "pat_demo_general_01" : super.dentalPatientForConnection(request);
  }
  protected dentalPolicy(...args: Parameters<ProductionAgent["dentalPolicy"]>) {
    if (!this.localQwen && args[0] === "Fixture: fail the booking-policy tool.") {
      throw Object.assign(new Error("Injected policy tool unavailability"), {name:"WorkflowToolFailure"});
    }
    return super.dentalPolicy(...args);
  }
}
export default {
  async fetch(request: Request, env: BaseEnv) {
    const url = new URL(request.url);
    const alternatePatient = secondaryPatient(env,url.hostname);
    if (url.hostname !== "127.0.0.1" && !alternatePatient) return new Response("Local fixture only", { status: 403 });
    if (url.pathname === "/api/calendar-preview" || url.pathname === "/api/calendar-preview/reset") {
      const now = previewClock(env)();
      return calendarPreview(request,env,now,()=>handler.fetch(new Request(new URL("/api/login",url),{
        method:"POST",headers:{Origin:url.origin},body:env.TEST_ACCESS_KEY
      }),offlineBindings(env)),alternatePatient);
    }
    return handler.fetch(request, offlineBindings(env));
  }
};

