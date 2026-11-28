import {useState} from "react";
import {turnCost,type ObservationSnapshot} from "../observability.ts";
import type {AICapacity} from "./ai-capacity.ts";

const money=(value:number|null)=>value===null?"Unavailable":`$${value.toFixed(8)}`;
export function ObservationPanel({snapshot,capacity,onRefresh,embedded=false,selectedRequestId,onSelect,diagnosticsAllowed=false}:{snapshot?:ObservationSnapshot;capacity?:AICapacity;onRefresh:()=>void;embedded?:boolean;selectedRequestId?:string;onSelect?:(id:string)=>void;diagnosticsAllowed?:boolean}){
  const [selected,setSelected]=useState("");
  const selectedId=selectedRequestId??selected;
  const turn=selectedId?snapshot?.turns.find(row=>row.requestId===selectedId):snapshot?.turns[0];
  const detailed=diagnosticsAllowed&&capacity&&"limitNeurons" in capacity?capacity:undefined;
  const cost=turn?turnCost(turn):undefined,metrics=snapshot?.sdkMetrics.at(-1);
  const calls=snapshot?.speechCalls??[],closed=calls.filter(call=>!call.local&&call.approximateDurationMs!==undefined);
  const seconds=closed.reduce((sum,call)=>sum+call.approximateDurationMs!/1000,0);
  const content = <>
    <p>Measurements and pricing estimates are separate from a provider invoice. Missing usage is never counted as zero.</p>
    {detailed?.enforcementEnabled === false && <p>Developer override: limit temporarily off until {detailed.bypassExpiresAt}. Reservations still accumulate; the displayed remaining amount is the reference cap, not permission to spend without a limit.</p>}
    {detailed&&<p id="ai-reservations">Daily application reservations: {detailed.baselineNeurons+detailed.reservedNeurons} / {detailed.limitNeurons} estimated Neurons; {detailed.remainingReservationNeurons} remaining. Reset: {detailed.resetAt}. Includes an earlier-usage baseline of {detailed.baselineNeurons}. These are retained estimates, not provider-reported billing.</p>}
    {snapshot&&snapshot.turns.length>0&&<label>Inspect turn <select aria-label="Inspect turn" value={selectedId} onChange={event=>onSelect?onSelect(event.target.value):setSelected(event.target.value)}><option value="">Latest turn</option>{snapshot.turns.map(row=><option key={row.requestId} value={row.requestId}>{row.source} · {row.status} · {row.requestId.slice(0,8)}</option>)}</select></label>}
    {snapshot&&turn?<>
      {turn.simulated&&<p className="scope" role="status">VALIDATION FIXTURE — model output and token values are simulated. No provider price is charged or inferred from these values.</p>}
      <dl><dt>Result</dt><dd>{turn.status}{turn.failure?` · ${turn.failure}`:""}</dd>
        <dt>Server handling</dt><dd>{turn.endedAt!==undefined?`${turn.endedAt-turn.startedAt} ms (measured; admission to saved result)` : "In progress"}</dd>
        <dt>Chat send → visible answer</dt><dd>{turn.browserVisibleMs!==undefined?`${Math.round(turn.browserVisibleMs)} ms (browser-reported; React display boundary)`:turn.source==="chat"?"Unavailable for this turn":"Not a chat turn"}</dd>
        <dt>Customer speech end → audible reply</dt><dd>Unavailable here. Acoustic playback and speech endpointing require a separate voice measurement.</dd>
        <dt>Latest SDK turn</dt><dd>{metrics?`${metrics.source} · ${metrics.outcome} · ${Math.round(metrics.turnTotalMs)} ms (server diagnostic; not linked to the selected request)` : "Unavailable"}</dd>
        <dt>Final transcript → first audio</dt><dd>{metrics?.finalInputToFirstAudioMs!==undefined?`${Math.round(metrics.finalInputToFirstAudioMs)} ms (latest SDK server turn; excludes browser playback)` : "Unavailable"}</dd>
        <dt>LLM input / output tokens</dt><dd>{turn.simulated?"Simulated — see call records":cost?.reportedLlmCalls?`${cost.inputTokens} / ${cost.outputTokens} (provider-reported; ${cost.reportedLlmCalls} calls)`:"Unavailable / no reported LLM usage"}{!!cost?.unreportedLlmCalls&&` · ${cost.unreportedLlmCalls} calls have missing usage`}</dd>
        <dt>LLM estimate</dt><dd>{money(cost?.llmUsd??null)} (reported tokens × published rate; before free allocation)</dd>
        <dt>TTS input</dt><dd>{turn.tts.length?`${cost?.ttsCharacters} submitted characters across ${turn.tts.length} attempts; ${turn.tts.filter(item=>item.status==="failed").length} failed`:turn.source==="voice"?"Unavailable: no attributed synthesis record":"Not used for this text/action turn"}</dd>
        <dt>TTS estimate</dt><dd>{money(cost?.ttsUsd??null)} (submitted characters × rate; actual billed characters unconfirmed)</dd>
        <dt>Known LLM + TTS subtotal</dt><dd>{money(cost?.knownSubtotalUsd??null)} — partial estimate, not the total conversation cost.</dd>
        <dt>STT call-duration proxy</dt><dd>{closed.length?`${seconds.toFixed(2)} seconds across ${closed.length} closed calls; estimate ${money(seconds/60*snapshot.prices.fluxPerMinute)}`:"No closed measured call available"}. Provider-billed audio duration is unavailable; startup, interrupted and open calls are excluded. This is session-level, not selected-turn billing.</dd>
      </dl>
      <p className="scope">USD rates checked {snapshot.prices.checked}: Qwen input ${snapshot.prices.qwenInputPerMillion}/M, output ${snapshot.prices.qwenOutputPerMillion}/M; Aura ${snapshot.prices.auraPerThousandCharacters}/1,000 characters; Flux ${snapshot.prices.fluxPerMinute}/minute. <a href={snapshot.prices.url} target="_blank" rel="noopener">Official price basis</a>. Subtotal excludes STT, missing receipts, embedding/storage/hosting costs, fees and taxes. Account Neurons are not per-session billing.</p>
      {turn.status==="outcome_unknown"&&<p role="alert">Check saved receipts before another action. <button type="button" className="secondary" onClick={onRefresh}>Refresh action status</button></p>}
      <h3>Actual tool operations</h3>{turn.tools.length?<ol>{turn.tools.map(event=><li key={event.invocationId}><code>{event.name}</code> · {event.phase} · {event.invokedBy??"legacy attribution unavailable"} · {Math.round(event.elapsedMs)} ms<br/>{Object.entries(event.summary).map(([key,value])=>`${key}: ${value??"unavailable"}`).join(" · ")}</li>)}</ol>:<p>No attributed tool operation for this turn.</p>}
      <h3>Model calls{diagnosticsAllowed?" and redacted inputs":""}</h3>{turn.calls.length?turn.calls.map(call=><details key={call.id}><summary>{call.model} · {call.status} · {call.elapsedMs??"in progress"} ms{call.failure?` · ${call.failure}`:""}</summary><p>{call.simulated?"Simulated fixture usage":`Provider-reported tokens: ${call.inputTokens??"unavailable"} input / ${call.outputTokens??"unavailable"} output`}.</p>{diagnosticsAllowed&&<pre>{JSON.stringify(call.prompt,null,2)}</pre>}</details>):<p>No model invocation recorded for this turn.</p>}
    </>:<p>No attributed measurements available. Older conversation history is preserved; it is not retroactively priced.</p>}
  </>;
  return embedded ? <section id="observability" aria-label="Conversation measurements">{content}</section> : <details id="observability"><summary>Conversation details</summary>{content}</details>;
}
