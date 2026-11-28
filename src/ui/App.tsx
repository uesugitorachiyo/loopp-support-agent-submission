import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { ConversationSession } from "./conversation-session.ts";
import { OperatorMeasurements } from "./OperatorMeasurements";
import { useFloatingPosition } from "./use-floating-position.ts";
import { Waveform } from "./Waveform.tsx";
import { ConversationActivity } from "./ConversationActivity.tsx";
import { ReviewPanel, toolLabel } from "./ReviewPanel.tsx";
import { SourceText } from "./SourceText.tsx";
import { AssessmentHost } from "./AssessmentHost.tsx";
import { capacityControls } from "./ai-capacity.ts";
import { AllowanceMeter } from "./AllowanceMeter.tsx";
import { presentation, initialChat, desktopSubmit, type PresentationState } from "./presentation.ts";
import { useManagedDialog, useViewport } from "./use-presentation.ts";
import { animateGenie } from "./genie-motion.ts";
import { cite } from "../policy/chunks.ts";
import { formatMinorAmount } from "../workflow/store.ts";
import { DEFAULT_STARTER_QUESTIONS } from "../support-config.ts";
import { VOICE_GREETING } from "../voice-greeting.ts";
import microphoneIcon from "./icons/microphone.svg?raw";
import mutedMicrophoneIcon from "./icons/microphone-muted.svg?raw";

type ActivityView = "activity" | "sources" | "review";
function MicrophoneIcon({ muted = false }: { muted?: boolean }) {
  // Both fragments are static, reviewed SVGs bundled with the widget.
  return <span className="mic-icon" aria-hidden="true" dangerouslySetInnerHTML={{ __html: muted ? mutedMicrophoneIcon : microphoneIcon }}/>;
}
function WaitingTime({active}:{active:boolean}) {
 const [seconds,setSeconds]=useState(0);
 useEffect(()=>{setSeconds(0);if(!active)return;const began=performance.now(),timer=setInterval(()=>setSeconds(Math.floor((performance.now()-began)/1000)),1000);return()=>clearInterval(timer);},[active]);
 // Visual elapsed waiting time only; do not flood the status live region or
 // misrepresent this as provider latency, progress percentage or a prediction.
 return active&&seconds>=2?<span aria-hidden="true"> · {seconds}s</span>:null;
}

function VoiceTimeRemaining({ endsAt }: { endsAt: number }) {
  const remaining = () => Math.max(0, Math.ceil((endsAt - Date.now()) / 1_000));
  const [seconds, setSeconds] = useState(remaining);
  useEffect(() => {
    setSeconds(remaining());
    const timer = setInterval(() => setSeconds(remaining()), 500);
    return () => clearInterval(timer);
  }, [endsAt]);
  const clock = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  return <span className="voice-clock">
    <span role="timer" aria-label="Voice time remaining">{clock}</span>
    {seconds <= 10 && <span role="status">Call ending soon</span>}
  </span>;
}

export function App({session,initialOpen=new URLSearchParams(location.search).get("support")==="open"}:{session:ConversationSession;initialOpen?:boolean}){
  return <><AssessmentHost/><SupportWidget session={session} initialOpen={initialOpen}/></>;
}
export function SupportWidget({session,initialOpen=false,launcherLabel="AI Support",calendarPreview=false}:{
  session:ConversationSession;initialOpen?:boolean;launcherLabel?:string;calendarPreview?:boolean;
}){
  const state=useSyncExternalStore(session.subscribe,session.getSnapshot), viewport=useViewport(), mobile=viewport.width<=760;
  const [view,setView]=useState<PresentationState>(()=>({open:initialOpen,mode:initialChat(viewport),returnMode:initialChat(viewport)}));
  const [activated,setActivated]=useState(initialOpen),[code,setCode]=useState("");
  const [tab,setTab]=useState<ActivityView|null>(null),[selectedId,setSelectedId]=useState(""),[unread,setUnread]=useState(false);
  const [approval,setApproval]=useState<{id:string;kind:"workflow"|"knowledge"}|null>(null);
  const support=useRef<HTMLDialogElement>(null), drawer=useRef<HTMLDialogElement>(null), confirmation=useRef<HTMLDialogElement>(null);
  const messages=useRef<HTMLDivElement>(null), composer=useRef<HTMLTextAreaElement>(null), launcher=useRef<HTMLButtonElement>(null);
  const motion=useRef<Animation|null>(null),openingByButton=useRef(false),closing=useRef(false);
  const follow=useRef(true), scrollAnchor=useRef(0), startInFlight=useRef(false);
  const floating=useFloatingPosition(calendarPreview,viewport.visibleWidth,viewport.height);
  const busy=state.processing||!!state.pendingChat||!!state.pendingAction, capacity=capacityControls(state.capacity);
  const { draft, chatDelivery } = state;
  const awaitingDelivery = !!state.pendingChat && chatDelivery?.status !== "accepted";
  const move=useCallback((type:Parameters<typeof presentation>[1]["type"])=>{
    if(messages.current)scrollAnchor.current=messages.current.scrollTop;
    setView(old=>presentation(old,{type,viewport}));
  },[viewport]);
  const heading=useRef<HTMLElement>(null);
  const onSupportOpen=useCallback(()=>{
    heading.current?.focus({preventScroll:true});
    if(!openingByButton.current||!support.current||!launcher.current)return;
    openingByButton.current=false;
    const animation=animateGenie(support.current,launcher.current,true);
    if(!animation)return;
    motion.current=animation;
    void animation.finished.then(()=>{
      if(motion.current!==animation||closing.current)return;
      motion.current=null;
      animation.cancel();
    },()=>{});
  },[]);
  const onSupportClose=useCallback(()=>{
    motion.current?.cancel();
    motion.current=null;
    closing.current=false;
    if(support.current){
      support.current.inert=false;
      delete support.current.dataset.genieClosing;
    }
    launcher.current?.focus({preventScroll:true});
  },[]);
  useManagedDialog(support,view.open,mobile&&(!calendarPreview||view.mode!=="sheet"),onSupportOpen,onSupportClose);useManagedDialog(drawer,!!tab&&view.open,mobile);useManagedDialog(confirmation,!!approval&&view.open,true);
  useEffect(()=>()=>{const animation=motion.current;motion.current=null;animation?.cancel();},[]);
  useEffect(()=>{
    if(calendarPreview)window.dispatchEvent(new Event("loopp:calendar-change"));
  },[calendarPreview,state.connected,state.messages.length,view.open]);
  useEffect(()=>{if(!activated)return;void session.start();const hide=()=>session.dispose();window.addEventListener("pagehide",hide);return()=>{window.removeEventListener("pagehide",hide);session.dispose();};},[activated,session]);
  useEffect(()=>{setView(old=>presentation(old,{type:"viewport",viewport}));},[viewport]);
  useEffect(()=>{
    if(!view.open||!state.authenticated)return;
    const check=()=>{if(document.visibilityState==="visible")void session.refreshCapacity();};
    const timer=setInterval(check,20_000);
    document.addEventListener("visibilitychange",check);
    return()=>{clearInterval(timer);document.removeEventListener("visibilitychange",check);};
  },[session,view.open,state.authenticated]);
  useEffect(()=>{if(!messages.current)return;if(follow.current)messages.current.scrollTop=messages.current.scrollHeight;else if(state.messages.length||state.streamingAssistant)setUnread(true);},[state.messages,state.streamingAssistant]);
  useEffect(()=>{const frame=requestAnimationFrame(()=>{if(messages.current)messages.current.scrollTop=follow.current?messages.current.scrollHeight:scrollAnchor.current;});return()=>cancelAnimationFrame(frame);},[view.open,view.mode,mobile,tab]);
  useEffect(()=>{if(view.mode==="voice"&&!state.calling&&!startInFlight.current&&!closing.current)move("end");},[state.calling,view.mode,move]);
  useEffect(()=>{
    const id=state.visibleRequest;
    if(!id||!view.open||tab)return;
    let frame=0;
    const note=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>{
      const reply=messages.current?.querySelector('.message.assistant[data-request-id="'+CSS.escape(id)+'"]');
      if(document.visibilityState==="visible"&&reply?.getClientRects().length)session.noteVisible(id);
    });};
    note();document.addEventListener("visibilitychange",note);
    return ()=>{cancelAnimationFrame(frame);document.removeEventListener("visibilitychange",note);};
  },[session,state.visibleRequest,view.open,tab]);
  const close=()=>{
    const dialog=support.current,button=launcher.current;
    if(closing.current||!dialog?.open||!button)return;
    closing.current=true;
    session.endCall();setApproval(null);setTab(null);
    const finish=()=>{if(dialog.isConnected)move("close");};
    let animation=motion.current;
    if(animation?.playState==="running")animation.reverse();
    else {animation?.cancel();animation=animateGenie(dialog,button,false)??null;}
    if(!animation){finish();return;}
    motion.current=animation;
    dialog.inert=true;
    dialog.dataset.genieClosing="";
    void animation.finished.then(finish,()=>{if(motion.current===animation)finish();});
  };
  const open=useCallback(()=>{
    if(closing.current)return;
    if(calendarPreview)window.dispatchEvent(new Event("loopp:booking-start"));
    openingByButton.current=true;setActivated(true);move(state.calling?"voice":"open");
  },[calendarPreview,state.calling,move]);
  useEffect(()=>{
    if(!calendarPreview)return;
    window.addEventListener("loopp:start-booking",open);
    return ()=>window.removeEventListener("loopp:start-booking",open);
  },[calendarPreview,open]);
  const scheduling=state.toolEvents.some(event=>event.name==="search_availability");
  useEffect(()=>{
    if(calendarPreview&&scheduling)window.dispatchEvent(new Event("loopp:booking-start"));
  },[calendarPreview,scheduling]);
  const minimize=()=>{setTab(null);setApproval(null);move("close");if(calendarPreview&&state.calling)window.dispatchEvent(new Event("loopp:show-calendar"));};
  const submitChat=(text:string)=>{
    composer.current?.focus({preventScroll:true});
    session.sendText(text);
  };
  const send=()=>submitChat(draft);
  const startVoice=async()=>{startInFlight.current=true;move("voice");try{await session.startCall();}finally{startInFlight.current=false;if(!session.getSnapshot().calling)move("end");}};
  const endVoice=()=>{session.endCall();move("end");};
  const latest=()=>{follow.current=true;setUnread(false);if(messages.current)messages.current.scrollTop=messages.current.scrollHeight;};
  const citedTurns=state.turns?.filter(turn=>turn.evidence?.sources?.length)??[];
  const selectedTurn=citedTurns.find(turn=>turn.requestId===selectedId);
  const sources=[...new Map((selectedTurn?.evidence?.sources ?? citedTurns.flatMap(turn=>turn.evidence?.sources??[]))
    .map(source=>[cite(source),source])).values()];
  const hasReviews=!!(state.proposals.length||state.knowledgeReviews.length||state.receipts.length);
  const pending=state.proposals.filter(p=>p.status==="pending"&&p.expires_at>Date.now()&&!state.receipts.some(r=>r.proposal_id===p.id||p.kind==="refund"&&r.kind==="refund"&&r.target_charge===p.target_charge)).length+state.knowledgeReviews.filter(r=>r.status==="pending"&&r.expiresAt>Date.now()).length;
  const activeTool=state.toolEvents.at(-1);
  const showActivity=!!(state.turns?.length||state.messages.length||state.chatDelivery||state.diagnosticsAllowed||state.dentalDebugEnabled);
  const dentalPreview=state.supportConfig.dentalPreview;
  const localPreview=dentalPreview==="local-qwen"||dentalPreview==="local-qwen-semantic";
  const localText=localPreview&&!state.supportConfig.localVoice;
  const status=!state.authenticated?"Private preview":!state.connected?"Reconnecting":state.microphoneSetupPending?"Microphone setup":state.voiceStarting?"Connecting voice":activeTool?.phase==="start"?(toolLabel[activeTool.name]??"Checking request"):busy&&state.status==="idle"?"Working":({idle:"Ready",listening:"Listening",thinking:"Processing",speaking:"Speaking"}[state.status]??state.status);
  const proposal=approval?.kind==="workflow"?state.proposals.find(p=>p.id===approval.id):undefined, review=approval?.kind==="knowledge"?state.knowledgeReviews.find(r=>r.id===approval.id):undefined;
  const approveDisabled=!state.connected||busy||state.calling||!approval||session.actionNeedsReconciliation(approval?.id??"")||!!proposal&&(proposal.status!=="pending"||proposal.expires_at<=Date.now()||state.receipts.some(r=>r.proposal_id===proposal.id||proposal.kind==="refund"&&r.kind==="refund"&&r.target_charge===proposal.target_charge))||!!review&&(review.status!=="pending"||review.expiresAt<=Date.now())||!proposal&&!review;
  const approve=()=>{if(approveDisabled||!approval)return;if(approval.kind==="knowledge")session.confirmKnowledge(approval.id);else session.confirm(approval.id);setApproval(null);};
  const rootStyle={"--ls-vw":`${viewport.visibleWidth}px`,"--ls-left":`${viewport.left}px`,"--ls-vh":`${viewport.height}px`,"--ls-top":`${viewport.top}px`} as CSSProperties;
  return <div className="loopp-support-root" style={rootStyle} data-presentation={view.mode}>
    <button ref={launcher} {...floating.handle("launcher")} style={floating.style("launcher")} title={calendarPreview?"Click to open or drag to move":undefined} className="support-launcher" hidden={view.open} aria-controls="support-window" aria-expanded={view.open} onClick={open}>{state.calling?"Return to call":launcherLabel}</button>
    <dialog ref={support} style={floating.style("panel")} id="support-window" className={"support-window mode-"+view.mode} aria-label="AI Support" onCancel={event=>{event.preventDefault();close();}}>
      <header className="app-header" {...floating.handle("panel")}><div className="brand"><strong ref={heading} tabIndex={-1} className="support-title">{state.supportConfig.brand === "Support" ? "AI Support" : state.supportConfig.brand}</strong><span className="status" id="status" role="status" data-voice-status={state.status}>{status}<WaitingTime active={busy&&!state.streamingAssistant}/></span></div><nav aria-label="Support controls">
        <button className={state.calling&&calendarPreview?"text-button":"window-control"} title={state.calling?"Minimize without ending call":"Minimize chat"} aria-label={state.calling?(calendarPreview?"Show calendar":"Minimize call"):"Minimize chat"} onClick={minimize}><span aria-hidden="true">−</span>{state.calling&&calendarPreview&&" Show calendar"}</button>
        {mobile&&view.mode!=="voice"&&viewport.height>620&&<button className="window-control" aria-label={view.mode==="sheet"?"Expand chat":"Collapse chat"} onClick={()=>move(view.mode==="sheet"?"expand":"collapse")}>{view.mode==="sheet"?"+":"▣"}</button>}
        <button className="window-control" aria-label="Close assistant" onClick={close}>×</button>
      </nav></header>
      {!state.authenticated?<main className="login-main"><section id="login"><h1>Let's talk.</h1><p>Open this private assessment with your preview access code.</p><form id="access" onSubmit={event=>{event.preventDefault();void session.login(code);setCode("");}}><input type="password" aria-label="Private preview access code" autoComplete="off" required value={code} onChange={event=>setCode(event.target.value)} disabled={state.booting}/><button disabled={state.booting}>Open preview</button></form>{state.error&&<p role="alert">{state.error}</p>}{draft&&<p>Your draft will be available after you reopen the preview.</p>}</section></main>:
      <section id="conversation" className="workspace">
        <div className={"conversation-body"+(tab?" panel-open":"")}>
          <div className="history-region"><div id="messages" ref={messages} role="log" aria-label="Conversation history" tabIndex={0} aria-live="off" onScroll={event=>{const area=event.currentTarget;scrollAnchor.current=area.scrollTop;follow.current=area.scrollHeight-area.clientHeight-area.scrollTop<48;if(follow.current)setUnread(false);}}>
            {!state.messages.length&&!state.streamingAssistant&&!state.pendingChat&&view.mode!=="voice"&&
              <section id="empty" aria-label="Suggested questions">
                <h1>How can I help?</h1>
                {dentalPreview
                  ? <p>Check availability and booking rules, or book and look up your own routine cleaning. Contact reception for treatment, insurance, payments, other patients, or changes to a saved appointment.</p>
                  : <p>Ask a question, speak, or try one of these.</p>}
                <div className="starter-questions">
                  {(state.supportConfig.starterQuestions??DEFAULT_STARTER_QUESTIONS).map(question=>
                    <button key={question} type="button" className="starter-question secondary"
                      disabled={!state.connected||busy||!capacity.chat} onClick={()=>submitChat(question)}>{question}</button>)}
                </div>
              </section>}
            {state.messages.map((message,index)=>{
              const turn=message.requestId?state.turns?.find(t=>t.requestId===message.requestId):undefined;
              const assistant=message.role==="assistant";
              const dentalReply=!!dentalPreview&&assistant;
              const latestReply=index===state.messages.length-1&&turn?.status==="completed";
              return <article className={"message "+message.role} key={message.requestId?message.requestId+message.role:index} data-request-id={message.requestId}>
                <small>{assistant?"AI Support":"You"}{message.source==="voice"?" · voice":""}</small>
                <SourceText text={message.text} compact={assistant} dentalReply={dentalReply}
                  booking={dentalReply&&latestReply?{disabled:!state.connected||busy||!capacity.chat,submit:text=>session.sendText(text)}:undefined}
                  onCitation={message.requestId&&turn?.evidence?.sources?.length?(href)=>{
                    if(turn.evidence?.sources?.some(s=>href===`/api/policy-sources/${s.documentId}/${s.version}#L${s.lineStart}-L${s.lineEnd}`)){
                      setSelectedId(message.requestId!);setTab("sources");
                    }
                  }:undefined}/>
                {assistant&&turn&&turn.status!=="completed"&&<p className="scope">{turn.status==="pending"?"In progress":`Response ${turn.status}; no new result is confirmed.`}</p>}
              </article>;
            })}
            {state.streamingAssistant&&<article className="message assistant" data-streaming="true"><small>AI Support · responding</small><SourceText text={state.streamingAssistant} compact dentalReply={!!dentalPreview}/></article>}
          </div>{unread&&<button className="latest-button secondary" onClick={latest}>Jump to latest</button>}</div>
          <dialog ref={drawer} id="conversation-panel" className="conversation-panel" aria-label="Conversation activity" onCancel={event=>{event.preventDefault();event.stopPropagation();setTab(null);}}>
            <header className="panel-heading"><h2>{tab==="sources"?"Policy sources":tab==="review"?"Review requests":"Conversation activity"}</h2><button className="text-button" aria-label="Close activity" onClick={()=>setTab(null)}>Close</button></header>
            <div key={tab} className="panel-scroll" id="detail-content">
              {tab!=="activity"&&<button className="activity-back text-button" onClick={()=>setTab("activity")}>← Conversation summary</button>}
              {tab==="activity"&&<ConversationActivity key={state.room} state={state} refresh={()=>session.refreshActionStatus()}
                measurements={<OperatorMeasurements session={session} state={state}/>}
                onSources={citedTurns.length?()=>{setSelectedId("");setTab("sources");}:undefined}
                onReview={hasReviews?()=>setTab("review"):undefined} pending={pending}/>}
              {tab==="sources"&&<section aria-label="Referenced policy passages">
                {selectedTurn&&<p className="source-question">{state.messages.find(m=>m.role==="user"&&m.requestId===selectedId)?.text}</p>}
                {sources.map(source=><article key={cite(source)} className="source-record"><h3>{source.title}</h3><small>v{source.version} · Lines {source.lineStart}–{source.lineEnd}</small><blockquote>{source.text}</blockquote><SourceText text={cite(source)}/></article>)}
              </section>}
              {tab==="review"&&<ReviewPanel state={state} session={session} busy={busy} onConfirm={(id,kind)=>setApproval({id,kind})}/>}
            </div>
          </dialog>
        </div>
        <div className="composer-area">
          {state.interim&&<p id="interim" role="status">{state.interim}</p>}
          {pending>0&&<div className="review-notice"><span>Review is optional. You can keep asking questions.</span><button className="text-button" onClick={()=>setTab("review")}>Review {pending===1?"request":"requests"}</button></div>}
          {state.error&&state.error!==chatDelivery?.reason&&<div id="error" className="error-bar" role="alert"><span>{state.error}</span><button className="text-button" onClick={()=>session.clearError()}>Dismiss</button></div>}
          {state.microphoneSetupPending&&<div className="mic-setup-notice">
            <p id="mic-setup-help" className="call-greeting" role="status">Allow microphone access in the browser’s permission prompt.</p>
            {!state.voiceStarting&&<button type="button" className="text-button" onClick={()=>location.reload()}>Reload to retry microphone</button>}
          </div>}
          {view.mode==="voice"&&<>
            {state.voiceInputIncomplete&&<p className="call-greeting" role="status">Only part of that came through. Say the full question again, or type it below.</p>}
            {state.callGreeting&&<p className="call-greeting" role="status">{state.callGreeting==="ready"?(state.callGreetingText??VOICE_GREETING):"The greeting couldn’t play. You can still speak, or switch back to chat."}</p>}
            <div className="voice" aria-label="Voice controls">
              <Waveform active={state.calling&&!state.voiceStarting} session={session}/>
              <div className="voice-state">
                <span>{state.microphoneSetupPending&&state.voiceStarting?"Waiting for microphone…":state.voiceStarting?"Connecting to voice server…":!state.calling?"Call ended":status}</span>
                {state.callEndsAt&&<VoiceTimeRemaining endsAt={state.callEndsAt}/>}
              </div>
            </div>
          </>}
          {chatDelivery&&chatDelivery.status!=="accepted"&&<div className="chat-delivery" data-delivery={chatDelivery.status} data-request-id={chatDelivery.requestId}>
            <span role="status">{chatDelivery.status==="waiting"?"Sending message…":chatDelivery.reason}</span>
            {chatDelivery.status==="unconfirmed"&&state.connected&&<button type="button" className="text-button" onClick={()=>{session.retryChat();composer.current?.focus({preventScroll:true});}}>Retry delivery</button>}
          </div>}
          {!!draft.trim()&&!state.connected&&!awaitingDelivery&&<p className="chat-delivery" role="status">Chat disconnected · Draft kept</p>}
          <form id="chat" onSubmit={event=>{event.preventDefault();send();}}>
            <textarea id="text" ref={composer} aria-label="Message" placeholder="Write a message…" rows={1} maxLength={1000} value={draft} readOnly={awaitingDelivery} onChange={event=>session.rememberDraft(event.target.value)} onFocus={()=>{if(view.mode==="sheet")move("expand");}} onKeyDown={event=>{if(desktopSubmit({key:event.key,shiftKey:event.shiftKey,isComposing:event.nativeEvent.isComposing,keyCode:event.nativeEvent.keyCode},viewport)){event.preventDefault();send();}}}/>
            <button type="button" id="call" className="secondary" disabled={localText||!state.calling&&(!state.connected||busy||!capacity.voice||state.microphoneSetupPending)}
              onClick={state.calling?endVoice:()=>void startVoice()}
              aria-label={state.calling?(state.voiceStarting?"Cancel voice setup":"End call"):"Start voice call"}
              title={localText?"Local Qwen preview supports text chat":state.calling?"Turn Voice off":"Turn Voice on"}
              aria-describedby={state.microphoneSetupPending?"mic-setup-help":!capacity.voice?"allowance-status":undefined}>
              <MicrophoneIcon muted={state.calling}/>
            </button>
            <button id="send" aria-label="Send message" aria-describedby={!capacity.chat?"allowance-status":undefined} disabled={!state.connected||busy||!capacity.chat||!draft.trim()}>↑</button>
          </form>
          <AllowanceMeter value={state.capacity} checking={!!state.capacityChecking} onRefresh={()=>void session.refreshCapacity()}/>
          <footer><span>{dentalPreview==="scripted" ? "Scripted preview · Fictional data"
            : dentalPreview==="live" ? "Qwen + Vectorize preview · Fictional data"
            : dentalPreview==="live-deepseek" ? "DeepSeek Flash + Vectorize preview · Fictional data"
            : dentalPreview==="local-qwen-semantic" ? "Local Qwen · Local BGE semantic search · "+(localText?"Text chat":"Parakeet + Kokoro voice")
            : dentalPreview==="local-qwen" ? "Local Qwen · Local policy index · "+(localText?"Text chat":"Parakeet + Kokoro voice")
            : dentalPreview==="unavailable" ? "Live AI setup incomplete · Fictional data"
            : "Fictional data · No real transactions"}</span>{showActivity&&
            <button className="text-button" aria-controls="conversation-panel" aria-expanded={!!tab}
              onClick={()=>{setSelectedId("");setTab(tab?null:"activity");}}>Conversation activity</button>}
          </footer>
        </div>
      </section>}
      <dialog ref={confirmation} className="confirmation-dialog" aria-label="Confirm simulated action" onCancel={event=>{event.preventDefault();event.stopPropagation();setApproval(null);}}><h2>{proposal?.kind==="refund"?"Confirm simulated refund?":"Request demo human review?"}</h2><p>No real money moves and no real person is contacted.</p>{proposal&&<p>{proposal.case_id} · {proposal.order_ref}{proposal.kind==="refund"?` · ${proposal.currency} ${formatMinorAmount(proposal.amount,proposal.currency_exponent)}`:""}<br/>Policy version {proposal.policy_version}</p>}{review&&<><p><strong>Original question</strong><br/>{review.question}</p><p><strong>Added detail</strong><br/>{review.followup}</p></>}<p>The server rechecks the current record and policy before saving the simulated result.</p>{state.calling&&<p>End the voice call before confirming.</p>}<div className="confirmation-actions"><button className="secondary" onClick={()=>setApproval(null)}>Cancel</button><button disabled={approveDisabled} onClick={approve}>Confirm demo request</button></div></dialog>
    </dialog>
  </div>;
}
