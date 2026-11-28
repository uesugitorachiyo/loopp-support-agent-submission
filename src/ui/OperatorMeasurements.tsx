import { toolLabel } from "./ReviewPanel";
import { useEffect, useState } from "react";
import { turnCost, type TurnObservation } from "../observability";
import type { ConversationSummary, Measurement } from "../observability";
import type { ConversationSession, ConversationState } from "./conversation-session";

const money=(value:number)=>new Intl.NumberFormat("en-US",{style:"currency",currency:"USD",minimumFractionDigits:2,maximumFractionDigits:6}).format(value);
const duration=(ms:number)=>ms<1000?Math.round(ms)+" ms":Number((ms/1000).toFixed(2))+" s";
const serviceName=(id:string)=>id.startsWith("@cf/deepseek-ai/deepseek-v4.1-flash")?"DeepSeek V4.1 Flash":id==="@cf/baai/bge-small-en-v1.5"?"BGE Small":id==="@cf/qwen/qwen3.8-27b"?"Qwen 3.8":id;

function Metric({label,value,note}:{label:string;value:string;note?:string}) {
    return <div><dt>{label}</dt><dd>{value}</dd>{note&&<dd className="measurement-note">{note}</dd>}</div>;
}
function Average({source,samples,total}:{source:"chat"|"voice";samples:Measurement;total:number}) {
    return <Metric label={source==="voice"?"Average voice response":"Average chat response"}
        value={samples.count?duration(samples.totalMs/samples.count):"Unavailable"}
        note={(source==="voice"?"Speech end to playback":"Send to visible reply")+" · "+samples.count+" of "+total+" measured"}/>;
}
function Prompt({value}:{value:unknown}) {
    if(typeof value==="string")return <p>{value}</p>;
    const data=value as {messages?:{role?:string;content?:unknown}[];input?:string;omitted?:string;redactedPreview?:string}|null;
    if(Array.isArray(data?.messages))return <>{data.messages.map((m,i)=><section key={i}><strong>{m.role==="system"?"Instructions":m.role==="context"?"Patient context":m.role??"Input"}</strong>
        <p>{typeof m.content==="string"?m.content:"Structured content omitted"}</p></section>)}</>;
    return <p>{data?.input??data?.omitted??data?.redactedPreview??"No text preview recorded."}</p>;
}
function TurnDetails({turn}:{turn:TurnObservation}) {
    const cost=turnCost(turn), ms=turn.source==="voice"?turn.browserVoiceMs:turn.browserVisibleMs;
    const steps = [...new Map(turn.tools.map(step=>[step.invocationId,step])).values()];
    const verdicts: Record<string,string> = {SUPPORTED:"Supported by current policy", PARTIAL:"Partially supported", UNSUPPORTED:"No supporting policy", CONFLICT:"Conflicting policy sources"};
    const phases = {start:"In progress",completed:"Done",failed:"Failed",cancelled:"Stopped"};
    return <div className="measurement-turn">
        <dl>{turn.source!=="action"&&<><dt>{turn.source==="voice"?"Speech end → reply playback":"Send → visible answer"}</dt><dd>{ms===undefined?"Unavailable":duration(ms)}</dd></>}
            <dt>Server handling</dt><dd>{turn.endedAt===undefined?"In progress":duration(turn.endedAt-turn.startedAt)}</dd>
            <dt>Input / output tokens</dt><dd>{cost.reportedLlmCalls?cost.inputTokens.toLocaleString()+" / "+cost.outputTokens.toLocaleString():"Unavailable"}</dd>
            <dt>Known estimated cost</dt><dd>{cost.knownSubtotalUsd===null?"Unavailable":money(cost.knownSubtotalUsd)}</dd>
        </dl>
        {turn.source==="chat"&&<p className="delivery-details measurement-note" data-delivery="accepted" data-request-id={turn.requestId}>Received by the server · Message request ID <code>{turn.requestId}</code></p>}
        {turn.simulated&&<p className="measurement-note">Simulated turn</p>}
        {steps.length>0&&<><h4>Actions taken</h4><ul className="measurement-actions">{steps.map(step=><li key={step.invocationId}>{toolLabel[step.name]??step.name} <small>{verdicts[String(step.summary.assessment)]??phases[step.phase]}</small></li>)}</ul></>}
        <h4>Prompt trace</h4>
        {turn.calls.length===0&&<p>No model calls were recorded for this turn.</p>}
        {turn.calls.map((call,i)=><details key={call.id} className="measurement-trace">
            <summary>{i+1}. {serviceName(call.model)} · {call.elapsedMs!==undefined?duration(call.elapsedMs):call.status}{call.status==="failed"?" · failed":""}</summary>
            <Prompt value={call.prompt}/>
        </details>)}
    </div>;
}
export function OperatorMeasurements({session,state}:{session:ConversationSession;state:ConversationState}) {
    const [drill,setDrill]=useState(false),[selected,setSelected]=useState("");
    const [summary,setSummary]=useState<ConversationSummary>(),[turn,setTurn]=useState<TurnObservation>();
    const [summaryError,setSummaryError]=useState(""),[turnError,setTurnError]=useState(""),[retry,setRetry]=useState(0);
    const turns=state.turns??[], last=turns.at(-1), id=selected||last?.requestId;
    useEffect(()=>{
        const controller=new AbortController();
        async function load(){
            try {const data=await session.measureConversation(controller.signal);if(!controller.signal.aborted){setSummary(data);setSummaryError("");}}
            catch(e){if(!controller.signal.aborted)setSummaryError(e instanceof Error?e.message:"Measurements unavailable.");}
        }
        void load();
        // Playback metrics may arrive after the server completes the turn.
        const refresh=setTimeout(load,3500);
        return ()=>{clearTimeout(refresh);controller.abort();};
    },[session,state.room,state.connected,last?.requestId,last?.status,state.calling,retry]);
    useEffect(()=>{
        setTurn(undefined);setTurnError("");
        if(!drill||!id)return;
        const controller=new AbortController();
        session.inspectTurn(id,controller.signal).then(value=>{if(!controller.signal.aborted)setTurn(value);},
            reason=>{if(!controller.signal.aborted)setTurnError(String(reason.message));});
        return ()=>controller.abort();
    },[session,state.room,id,drill,last?.status,retry]);
    const progress=state.voiceProgress;
    return <section id="observability" className="measurement-overview" aria-label="Conversation measurements">
        <h3>Conversation summary</h3>
        {summaryError&&<p role="status">{summaryError} <button className="text-button" onClick={()=>setRetry(n=>n+1)}>Retry</button></p>}
        {!summary&&!summaryError&&<p role="status">Loading measurements…</p>}
        {summary&&<>
            <p className="measurement-context">{summary.total===0?"No measured turns yet":Object.entries(summary.counts).filter(([,n])=>n).map(([source,n])=>n+" "+source+" "+(n===1?"turn":"turns")).join(" · ")}</p>
            {summary.total>0&&<>
                <dl className="measurement-stats">
                    {summary.counts.voice>0&&<Average source="voice" samples={summary.latency.voice} total={summary.counts.voice}/>}
                    {summary.counts.chat>0&&<Average source="chat" samples={summary.latency.chat} total={summary.counts.chat}/>}
                    <Metric label="Reported tokens" value={summary.reportedCalls?(summary.inputTokens+summary.outputTokens).toLocaleString():"Unavailable"}
                        note={summary.reportedCalls?summary.inputTokens.toLocaleString()+" in · "+summary.outputTokens.toLocaleString()+" out":undefined}/>
                    <Metric label="Estimated cost" value={summary.pricedTurns?money(summary.subtotalUsd):"Unavailable"} note="Model usage + speech synthesis"/>
                </dl>
                {summary.missingCalls>0&&<p className="measurement-note">Token usage missing for {summary.missingCalls} model {summary.missingCalls===1?"call":"calls"}.</p>}
                {summary.services.length>0&&<p className="measurement-services"><strong>Services used</strong>{summary.services.map(serviceName).join(" · ")}</p>}
                <p className="measurement-note">Cost covers recorded, priced usage. Speech recognition, retrieval and unreported usage are excluded.</p>
            </>}
        </>}
        {(turns.length>0||progress)&&<details className="measurement-drill" onToggle={e=>setDrill(e.currentTarget.open)}>
            <summary>Turn measurements</summary>
            {drill&&<>{turns.length>0&&<label>Inspect turn<select aria-label="Inspect turn" value={id} onChange={e=>setSelected(e.target.value)}>
                {[...turns].reverse().map((t,i)=><option key={t.requestId} value={t.requestId}>#{turns.length-i} · {state.messages.find(m=>m.role==="user"&&m.requestId===t.requestId)?.text.slice(0,80)||t.source}</option>)}
            </select></label>}
            {turn?.requestId===id&&turn?<TurnDetails turn={turn}/>:turnError?<p role="status">{turnError}</p>:id?<p role="status">Loading turn…</p>:null}
            {progress&&<details className="call-diagnostics"><summary>Call diagnostics · {state.calling?"current call":"last call"}</summary>
                <dl>{[["Microphone",[progress.microphone,progress.signal].filter(Boolean).join(" · ")],["Connection",progress.connection],["Transcription",progress.transcription],["Server receipt",progress.receipt],["Call reference",progress.id]].map(([k,v])=>v&&<div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
            </details>}
            <button type="button" className="text-button" onClick={()=>setRetry(n=>n+1)}>Refresh measurements</button>
            {state.dentalDebugEnabled&&<button type="button" className="text-button" onClick={()=>session.downloadDebugLog()}>Download measurements</button>}</>}
        </details>}
    </section>;
}
