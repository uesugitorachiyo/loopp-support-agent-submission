import type {VoiceTurnMetrics} from "agents/voice";
import {aiBudgetError, DEEPSEEK_FLASH} from "./ai-budget.ts";
import type {ToolEvent} from "./workflow/tools.ts";

export const PRICE_BASIS={checked:"2026-11-26",url:"https://developers.cloudflare.com/workers-ai/platform/pricing/",currency:"USD",qwenInputPerMillion:0.45,qwenOutputPerMillion:3.2,deepSeekInputPerMillion:0.30,deepSeekOutputPerMillion:1.20,auraPerThousandCharacters:0.015,fluxPerMinute:0.0077} as const;
export type FailureCode="timeout"|"rate_limited"|"tool_failure"|"cancelled"|"service_unavailable"|"outcome_unknown"|"budget_exhausted";
export interface ProviderCall {id:string;model:string;startedAt:number;elapsedMs?:number;status:"running"|"completed"|"failed";prompt:unknown;inputTokens?:number;outputTokens?:number;failure?:FailureCode;simulated:boolean}
export interface TurnObservation {requestId:string;source:"chat"|"voice"|"action";startedAt:number;endedAt?:number;status:"running"|"completed"|"failed"|"interrupted"|"outcome_unknown";calls:ProviderCall[];tools:ToolEvent[];tts:{characters:number;status:"completed"|"failed";elapsedMs:number;local?:true}[];failure?:FailureCode;browserVisibleMs?:number;browserVoiceMs?:number;speechBackend?:"cloudflare"|"local"|"fixture";policyReads?:{index?:string;cloud:boolean;queries:number;sources:number};proposalId?:string;simulated:boolean}
export interface SpeechCall {id:string;startedAt:number;endedAt?:number;status:"running"|"closed"|"interrupted";approximateDurationMs?:number;local?:true}
export interface ObservationSnapshot {turns:TurnObservation[];speechCalls:SpeechCall[];sdkMetrics:VoiceTurnMetrics[];prices:typeof PRICE_BASIS}
export function publicObservations(snapshot:ObservationSnapshot,diagnosticsAllowed=false):ObservationSnapshot {
  return {...snapshot,turns:snapshot.turns.map(turn=>({...turn,calls:turn.calls.map(call=>({...call,prompt:diagnosticsAllowed?redactTrace(call.prompt):{omitted:"Operator diagnostics are not enabled for this session"}})),tools:turn.tools.map(tool=>({...tool,summary:redactTrace(tool.summary) as typeof tool.summary}))}))};
}

// Copies intended model inputs only; transport headers/options are never read.
// This finite redactor is for synthetic-demo diagnostics, not a DLP guarantee.
export function redactTrace(value:unknown):unknown {
  const clean=(input:unknown,depth:number):unknown=>{
    if(depth>12)return "[depth omitted]";
    if(typeof input==="string"){let text=input.replace(/Bearer\s+[^\s"']+/gi,"Bearer [REDACTED]").replace(/\b(?:sk-[\w-]{12,}|cfat_[\w-]{12,})\b/g,"[REDACTED]");if(text.includes("@"))text=text.replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g,"[REDACTED EMAIL]");return text.replace(/(?:\+?\d[\d ()-]{7,}\d)/g,"[REDACTED NUMBER]");}
    if(Array.isArray(input))return input.slice(0,40).map(item=>clean(item,depth+1));
    if(input&&typeof input==="object")return Object.fromEntries(Object.entries(input).slice(0,50).map(([key,item])=>[key,/token|secret|password|authorization|cookie|api.?key|actor|email|phone|address/i.test(key)?"[REDACTED]":clean(item,depth+1)]));
    return input;
  };
  const result=clean(value,0),json=JSON.stringify(result);
  return json&&json.length>18000?{truncated:true,redactedPreview:json.slice(0,18000)}:result;
}
export function failureCode(error:unknown,signal?:AbortSignal):FailureCode {
  if(signal?.aborted)return "cancelled";
  if(aiBudgetError(error)?.code==="exhausted")return "budget_exhausted";
  let current=error;
  for(let i=0;i<5&&current&&typeof current==="object";i++){
    const item=current as {name?:string;status?:number;statusCode?:number;cause?:unknown};
    if(item.name==="TimeoutError")return "timeout";
    if(item.status===429||item.statusCode===429)return "rate_limited";
    if(item.name==="WorkflowToolFailure")return "tool_failure";
    current=item.cause;
  }
  return "service_unavailable";
}
export function recoveryText(code:FailureCode){
  if(code==="budget_exhausted")return "Today's application AI budget is exhausted. Your saved conversation and receipts are still available. No additional AI request was sent.";
  if(code==="outcome_unknown")return "The simulated action outcome is not verified. Refresh action status to read the saved receipt before trying again. Do not submit another action yet.";
  if(code==="rate_limited")return "The service is temporarily limiting requests. Your conversation is saved. Wait briefly, then send a new message. No action was approved by this reply.";
  if(code==="tool_failure")return "I could not finish checking the required records. Your conversation is saved. Please try the check again later; I have not approved a refund or ticket.";
  return "That check did not finish in time or the service was unavailable. Your conversation is saved. You can send a new message to try again. I have not confirmed a new result.";
}
const count=(value:unknown)=>typeof value==="number"&&Number.isFinite(value)&&value>=0?value:undefined;
export function reportedTokens(result:unknown){
  const usage=(result as {usage?:{prompt_tokens?:number;completion_tokens?:number}}|null)?.usage;
  return{inputTokens:count(usage?.prompt_tokens),outputTokens:count(usage?.completion_tokens)};
}
export function turnCost(turn:TurnObservation){
  const llm=turn.calls.filter(call=>call.model==="@cf/qwen/qwen3.8-27b"||call.model===DEEPSEEK_FLASH),known=llm.filter(call=>!call.simulated&&call.inputTokens!==undefined&&call.outputTokens!==undefined);
  const inputTokens=known.reduce((sum,call)=>sum+call.inputTokens!,0),outputTokens=known.reduce((sum,call)=>sum+call.outputTokens!,0);
  const ttsCharacters=turn.tts.reduce((sum,item)=>sum+item.characters,0);
  const llmUsd=known.length?known.reduce((sum,call)=>{
    const deepSeek=call.model===DEEPSEEK_FLASH;
    const inputRate=deepSeek?PRICE_BASIS.deepSeekInputPerMillion:PRICE_BASIS.qwenInputPerMillion;
    const outputRate=deepSeek?PRICE_BASIS.deepSeekOutputPerMillion:PRICE_BASIS.qwenOutputPerMillion;
    return sum+(call.inputTokens!*inputRate+call.outputTokens!*outputRate)/1e6;
  },0):null;
  const cloudTts=turn.tts.filter(item=>!item.local);
  const ttsUsd=!turn.simulated&&cloudTts.length?cloudTts.reduce((sum,item)=>sum+item.characters,0)*PRICE_BASIS.auraPerThousandCharacters/1000:null;
  return{inputTokens,outputTokens,reportedLlmCalls:known.length,unreportedLlmCalls:llm.filter(call=>!call.simulated&&(call.inputTokens===undefined||call.outputTokens===undefined)).length,llmUsd,ttsCharacters,ttsUsd,knownSubtotalUsd:llmUsd===null&&ttsUsd===null?null:(llmUsd??0)+(ttsUsd??0),simulated:turn.simulated};
}

export type Measurement = { count: number; totalMs: number };

export function conversationSummary(turns: Iterable<TurnObservation>) {
    const latency = {voice:{count:0,totalMs:0},chat:{count:0,totalMs:0}};
    const services = new Set<string>();
    const counts = {voice:0,chat:0,action:0};
    let total=0, inputTokens=0, outputTokens=0, reportedCalls=0, missingCalls=0, pricedTurns=0, subtotalUsd=0;
    for(const turn of turns) {
        total++;
        counts[turn.source]++;
        if(turn.source!=="action") {
            const ms=turn.source==="voice"?turn.browserVoiceMs:turn.browserVisibleMs;
            if(typeof ms==="number" && Number.isFinite(ms) && ms>=0) {
                latency[turn.source].count++;
                latency[turn.source].totalMs+=ms;
            }
        }
        const cost=turnCost(turn);
        inputTokens+=cost.inputTokens;
        outputTokens+=cost.outputTokens;
        reportedCalls+=cost.reportedLlmCalls;
        missingCalls+=cost.unreportedLlmCalls;
        if(cost.knownSubtotalUsd!==null) {
            pricedTurns++;
            subtotalUsd+=cost.knownSubtotalUsd;
        }
        for(const call of turn.calls) services.add(call.model);
        if(turn.policyReads?.queries) services.add(turn.policyReads.cloud?"Vectorize":turn.policyReads.index??"Policy index");
        if(turn.policyReads?.cloud && turn.policyReads.sources) services.add("D1");
        if(turn.source==="voice" && turn.speechBackend) {
            services.add(turn.speechBackend==="cloudflare"?"Deepgram Flux":turn.speechBackend==="local"?"Local speech recognition":"Fixture speech recognition");
            if(turn.tts.length) services.add(turn.speechBackend==="cloudflare"?"Aura-1":turn.speechBackend==="local"?"Local speech synthesis":"Fixture speech synthesis");
        }
    }
    return {total,counts,latency,inputTokens,outputTokens,reportedCalls,missingCalls,pricedTurns,subtotalUsd,services:[...services]};
}
export type ConversationSummary = ReturnType<typeof conversationSummary>;

type Sql=Pick<SqlStorage,"exec">;
export class SynthesisAttribution {
  private tickets:{requestId:string;signal:AbortSignal;text:string}[]=[];
  enqueue(requestId:string,signal:AbortSignal,text:string){this.tickets=this.tickets.filter(ticket=>!ticket.signal.aborted);if(!signal.aborted)this.tickets.push({requestId,signal,text});}
  take(text:string){this.tickets=this.tickets.filter(ticket=>!ticket.signal.aborted);const index=this.tickets.findIndex(ticket=>ticket.text===text);return index>=0?this.tickets.splice(index,1)[0].requestId:undefined;}
}
export class ObservationStore {
  private sql:Sql;
  private now:()=>number;
  constructor(sql:Sql,now=Date.now){
    this.sql=sql;this.now=now;
    sql.exec("CREATE TABLE IF NOT EXISTS loopp_observation_turns (request_id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS loopp_observation_meta (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  }
  get(id:string):TurnObservation|undefined {const row=this.sql.exec<{data:string}>("SELECT data FROM loopp_observation_turns WHERE request_id=?",id).toArray()[0];return row?JSON.parse(row.data):undefined;}
  private put(row:TurnObservation){this.sql.exec("INSERT INTO loopp_observation_turns VALUES (?,?) ON CONFLICT(request_id) DO UPDATE SET data=excluded.data",row.requestId,JSON.stringify(row));}
  update(id:string,change:(row:TurnObservation)=>void){const row=this.get(id);if(row){change(row);this.put(row);}}
  begin(id:string,source:TurnObservation["source"],simulated=false){if(!this.get(id))this.put({requestId:id,source,startedAt:this.now(),status:"running",calls:[],tools:[],tts:[],simulated});}
  finish(id:string,status:TurnObservation["status"],failure?:FailureCode){this.update(id,row=>{row.status=status;row.endedAt??=this.now();if(failure)row.failure=failure;});}
  modelStart(id:string,model:string,input:unknown){const callId=crypto.randomUUID();this.update(id,row=>row.calls.push({id:callId,model,startedAt:this.now(),status:"running",prompt:redactTrace(input),simulated:row.simulated}));return callId;}
  modelEnd(id:string,callId:string,result:unknown,error?:unknown){this.update(id,row=>{const call=row.calls.find(item=>item.id===callId);if(!call)return;call.elapsedMs=this.now()-call.startedAt;call.status=error?"failed":"completed";if(error)call.failure=failureCode(error);else Object.assign(call,reportedTokens(result));});}
  tool(id:string,event:ToolEvent){this.update(id,row=>{const old=row.tools.findIndex(item=>item.invocationId===event.invocationId);if(old<0)row.tools.push(event);else if(row.tools[old].phase==="start")row.tools[old]=event;});}
  tts(id:string,text:string,elapsedMs:number,ok:boolean,local=false){this.update(id,row=>row.tts.push({characters:[...text].length,elapsedMs,status:ok?"completed":"failed",...(local ? {local:true} : {})}));}
  browserTiming(id:string,value:number){const row=this.get(id);if(row?.source==="chat"&&row.endedAt&&row.browserVisibleMs===undefined&&Number.isFinite(value)&&value>=0&&value<=300000){row.browserVisibleMs=value;this.put(row);}}
  voiceTiming(id:string,value:number){
    const row=this.get(id);
    if(row?.source==="voice" && row.browserVoiceMs===undefined && Number.isFinite(value) && value>=0 && value<=300000){
      row.browserVoiceMs=value;this.put(row);
    }
  }
  private meta<T>(id:string,fallback:T):T{const row=this.sql.exec<{data:string}>("SELECT data FROM loopp_observation_meta WHERE id=?",id).toArray()[0];return row?JSON.parse(row.data):fallback;}
  private setMeta(id:string,value:unknown){this.sql.exec("INSERT INTO loopp_observation_meta VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",id,JSON.stringify(value));}
  sdk(metrics:VoiceTurnMetrics){const rows=this.meta<VoiceTurnMetrics[]>("sdk",[]);this.setMeta("sdk",[...rows,metrics].slice(-12));}
  callStart(local=false){const row:SpeechCall={id:crypto.randomUUID(),startedAt:this.now(),status:"running",...(local ? {local:true} : {})};this.setMeta("speech",[...this.meta<SpeechCall[]>("speech",[]),row]);return row.id;}
  callEnd(id:string){const rows=this.meta<SpeechCall[]>("speech",[]),row=rows.find(item=>item.id===id);if(row&&row.status==="running"){row.status="closed";row.endedAt=this.now();row.approximateDurationMs=row.endedAt-row.startedAt;this.setMeta("speech",rows);}}
  recover(){for(const item of this.snapshot().turns)if(item.status==="running")this.finish(item.requestId,"interrupted","cancelled");const calls=this.meta<SpeechCall[]>("speech",[]);for(const call of calls)if(call.status==="running")call.status="interrupted";this.setMeta("speech",calls);}
  conversationSummary(){
    const rows=this.sql.exec<{data:string}>("SELECT data FROM loopp_observation_turns");
    function* measurements(){for(const row of rows) yield JSON.parse(row.data) as TurnObservation;}
    return conversationSummary(measurements());
  }
  snapshot():ObservationSnapshot {return{turns:this.sql.exec<{data:string}>("SELECT data FROM loopp_observation_turns ORDER BY rowid DESC LIMIT 12").toArray().map(row=>JSON.parse(row.data)),speechCalls:this.meta("speech",[]),sdkMetrics:this.meta("sdk",[]),prices:PRICE_BASIS};}
}

// Only system instructions and a prompt shape belong in dental diagnostics. Natural
// language, patient context, confirmation references and vector inputs can be private.
export function dentalTrace(input:unknown) {
  if (!input || typeof input !== "object") return {omitted:"Private input"};
  const fields=input as Record<string,unknown>;
  if(!Array.isArray(fields.messages)) return {input:"Private embedding text omitted"};
  return {messages:fields.messages.map((message: {role?:unknown;content?:unknown})=>({
    role:message?.role==="system" ? "system" : "context",
    content:message?.role==="system" && typeof message.content==="string" ? message.content.slice(0,6000) : "[Patient context omitted]"
  }))};
}

// Transparent binding decoration: the official provider still sends the same
// input/options to the same AI binding; no response stream is consumed here.
export function observeBinding(binding:Ai,store:ObservationStore,requestId:string,changed:()=>void,trace:(input:unknown)=>unknown=input=>input,label:(model:string)=>string=model=>model):Ai {
  return new Proxy(binding,{get(target,key){if(key!=="run"){const value=Reflect.get(target,key,target);return typeof value==="function"?value.bind(target):value;}
    return async(model:string,input:unknown,options?:unknown)=>{const call=store.modelStart(requestId,label(model),trace(input));changed();try{const result=await Reflect.apply(target.run,target,[model,input,options]);store.modelEnd(requestId,call,result);changed();return result;}catch(error){store.modelEnd(requestId,call,null,error);changed();throw error;}};
  }});
}
