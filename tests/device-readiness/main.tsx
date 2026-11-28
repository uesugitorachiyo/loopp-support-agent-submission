// Test-only local device probe. No synthetic microphone or stored audio. Provider mode is supplied by the protected test entry.
import React from "react";
import { createRoot } from "react-dom/client";
import { VoiceClient, WebSocketVoiceTransport } from "agents/voice/client";
import { ConversationSession } from "../../src/ui/conversation-session.ts";
import { App } from "../../src/ui/App.tsx";
import "../../src/host.css";
import "../../src/style.css";
const panel=document.getElementById("readiness-result")!;
const diagnostic=document.getElementById("readiness")!,diagnosticToggle=document.getElementById("diagnostics-toggle")!;
diagnosticToggle.onclick=()=>{const open=diagnostic.hidden;diagnostic.hidden=!open;diagnosticToggle.setAttribute("aria-expanded",String(open));};
diagnostic.addEventListener("keydown",event=>{if(event.key==="Escape"){event.stopPropagation();diagnostic.hidden=true;diagnosticToggle.setAttribute("aria-expanded","false");diagnosticToggle.focus();}});
const tracks:MediaStreamTrack[]=[];
const original=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
const result={actualDevice:true,providerRequests:null as number|null,rawAudioStored:false,microphoneRequests:0,levelEvents:0,levelMin:null as number|null,levelMax:0,liveTracks:0,endedTracks:0,connected:false,calling:false,starting:false,status:"idle",error:"",modelCalls:null as number|null,ttsCalls:null as number|null,ttsCharacters:null as number|null,pcmFrames:null as number|null,sentPcmFrames:0,liveTranscribers:null as number|null,localReadyMs:null as number|null};
navigator.mediaDevices.getUserMedia=async constraints=>{result.microphoneRequests++;const media=await original(constraints);tracks.push(...media.getTracks());render();return media;};
const render=()=>{result.liveTracks=tracks.filter(t=>t.readyState==="live").length;result.endedTracks=tracks.filter(t=>t.readyState==="ended").length;panel.textContent=JSON.stringify({...result,audioContexts:typeof audioStates==="undefined"?[]:audioStates,playback:typeof playback==="undefined"?{}:playback},null,2);};
const nativeAudioContext=window.AudioContext;
const audioStates: {state:string;resumeStarted?:number;resumeSettled?:number}[]=[];
const playback={started:0,settled:0,bufferStarts:0,bufferStopCalls:0,bufferEnded:0,lastBufferStartMs:null as number|null,lastBufferStopMs:null as number|null};
window.AudioContext=class extends nativeAudioContext {
 private trace:{state:string;resumeStarted?:number;resumeSettled?:number};
 constructor(options?:AudioContextOptions){super(options);this.trace={state:this.state};audioStates.push(this.trace);this.addEventListener("statechange",()=>{this.trace.state=this.state;render();});}
 override createBufferSource(){const node=super.createBufferSource(),start=node.start.bind(node),stop=node.stop.bind(node);node.start=(...args:Parameters<AudioBufferSourceNode["start"]>)=>{playback.bufferStarts++;playback.lastBufferStartMs=Math.round(performance.now());render();start(...args);};node.stop=(...args:Parameters<AudioBufferSourceNode["stop"]>)=>{playback.bufferStopCalls++;playback.lastBufferStopMs=Math.round(performance.now());render();stop(...args);};node.addEventListener("ended",()=>{playback.bufferEnded++;render();});return node;}
 override resume(){this.trace.resumeStarted=Math.round(performance.now());render();return super.resume().then(()=>{this.trace.resumeSettled=Math.round(performance.now());this.trace.state=this.state;render();});}
};
const nativePlay=HTMLMediaElement.prototype.play;
HTMLMediaElement.prototype.play=function(){playback.started++;render();return nativePlay.call(this).then(()=>{playback.settled++;render();});};
let session:ConversationSession|undefined,started=0,wasStarting=false;
const openSession=async(createNew:boolean)=>{
 const reply=await fetch(createNew?"/__test/login":"/api/session",{method:createNew?"POST":"GET"});if(!reply.ok){panel.textContent="Local bootstrap failed";return;}
 if(new URLSearchParams(location.search).get("preview")==="owner"){
  const prepared=await fetch("/__test/owner-prepare",{method:"POST"});if(!prepared.ok){panel.textContent="Fictional preview data could not be prepared.";diagnostic.hidden=false;diagnosticToggle.setAttribute("aria-expanded","true");return;}
 }
 session?.dispose();session=new ConversationSession({storage:sessionStorage,createClient:room=>{
  const transport=new WebSocketVoiceTransport({agent:"my-voice-agent",name:room});
  const sendBinary=transport.sendBinary.bind(transport);
  transport.sendBinary=data=>{result.sentPcmFrames++;return sendBinary(data);};
  const client=new VoiceClient({agent:"my-voice-agent",name:room,transport});
  client.addEventListener("audiolevelchange",level=>{result.levelEvents++;if(Number.isFinite(level)){result.levelMin=Math.min(result.levelMin??level,level);result.levelMax=Math.max(result.levelMax,level);}render();});
  client.addEventListener("custommessage",value=>{const data=value as {type?:string;feeds?:number;model?:number;tts?:number;ttsCharacters?:number;liveSessions?:number|null;actualProviderRequests?:number};if(data.type==="test_recovery_stats"){result.modelCalls=data.model??null;result.ttsCalls=data.tts??null;result.ttsCharacters=data.ttsCharacters??null;result.pcmFrames=data.feeds??null;result.liveTranscribers=data.liveSessions??null;result.providerRequests=data.actualProviderRequests??null;render();}});
  document.getElementById("stats")!.onclick=()=>client.sendJSON({type:"test_recovery_stats"});
  return client;
 }});
 session.subscribe(()=>{const state=session!.getSnapshot();if(state.voiceStarting&&!wasStarting){started=performance.now();result.localReadyMs=null;}wasStarting=!!state.voiceStarting;if(state.calling&&!state.voiceStarting&&started&&result.localReadyMs===null)result.localReadyMs=Math.round(performance.now()-started);Object.assign(result,{connected:state.connected,calling:state.calling,starting:!!state.voiceStarting,status:state.status,error:state.error});render();});
 createRoot(document.getElementById("app")!).render(<App session={session} initialOpen={new URLSearchParams(location.search).get("preview")!=="owner"}/>);
 if(new URLSearchParams(location.search).get("preview")==="owner")sessionStorage.setItem("loopp-owner-preview-created","1");
 document.getElementById("bootstrap")!.setAttribute("disabled","");document.getElementById("resume")!.setAttribute("disabled","");render();
};
document.getElementById("bootstrap")!.onclick=()=>void openSession(true);
document.getElementById("resume")!.onclick=()=>void openSession(false);
window.addEventListener("pagehide",()=>{session?.dispose();tracks.forEach(t=>t.stop());});
render();

if(new URLSearchParams(location.search).get("preview")==="owner")void openSession(sessionStorage.getItem("loopp-owner-preview-created")!=="1");
