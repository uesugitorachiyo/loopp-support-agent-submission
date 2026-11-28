import { useEffect, useRef } from "react";
import type { ConversationSession } from "./conversation-session.ts";
// Actual input-level envelope from the official SDK; no second microphone,
// AudioContext, PCM recorder or independent permission prompt.
export function Waveform({active,session}:{active:boolean;session:ConversationSession}) {
 const canvas=useRef<HTMLCanvasElement>(null);
 const meter=useRef<HTMLDivElement>(null);
 useEffect(()=>{
  const surface=canvas.current!,levelMeter=meter.current!,draw=surface.getContext("2d");if(!draw)return;
  const ink=getComputedStyle(surface).color,levels:number[]=[];let frame=0,disposed=false;
  const barCount=19;
  const sample=(level:number)=>{levels.push(Math.max(0,Math.min(1,level)));if(levels.length>barCount)levels.shift();};
  const unsubscribe=active?session.subscribeAudioLevel(sample):()=>{};
  if(active)sample(session.getAudioLevel());
  const render=()=>{
   if(disposed)return;
   const {width,height}=surface;
   draw.clearRect(0,0,width,height);
   draw.strokeStyle=ink;draw.lineWidth=2.5;draw.lineCap="round";draw.beginPath();
   const values=[...Array<number>(barCount-levels.length).fill(0),...levels];
   values.forEach((level,index)=>{
    const x=(index+.5)*width/barCount,amplitude=Math.max(1,Math.sqrt(level)*height*.39);
    draw.moveTo(x,height/2-amplitude);
    draw.lineTo(x,height/2+amplitude);
   });
   draw.stroke();
   const peak = Math.max(...values);
   const level = Math.round(Math.sqrt(Math.min(1, peak / .2)) * 100);
   levelMeter.style.setProperty("--mic-input", level + "%");
   levelMeter.setAttribute("aria-valuenow", String(level));
   Object.assign(surface.dataset,{active:String(active),range:String(peak-Math.min(...values)),min:String(Math.min(...values)),max:String(peak),signal:"sdk-rms-envelope"});
   if(active)frame=requestAnimationFrame(render);
  };
  render();return()=>{disposed=true;unsubscribe();cancelAnimationFrame(frame);};
 },[active,session]);
 return <div className="voice-meter">
  <canvas ref={canvas} id="waveform" width="144" height="52" aria-hidden="true"/>
  <div ref={meter} className="mic-input-meter" role="meter" aria-label="Microphone input level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={0}><span/></div>
 </div>;
}
