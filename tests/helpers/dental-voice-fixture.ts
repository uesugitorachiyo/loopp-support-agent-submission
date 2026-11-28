import type { Connection } from "agents";
import type { Transcriber, TranscriberSessionOptions } from "agents/voice";

// Test Worker only. Injects provider events into the production Flux callback wrapper.
// Silence is a PCM container for the SDK transport; it is never labelled audible speech.
export class DentalVoiceFixture {
    private sessions=new Map<string,TranscriberSessionOptions>();
    private holdOn?:number;
    private releaseClip?:()=>void;
    private connection?:Connection;
    private frames=0;
    private starts=0;
    private clips=0;
    provider(connection:Connection):Transcriber {
        return {createSession:(options={})=>{
            this.starts++;this.sessions.set(connection.id,options);
            return {feed:()=>{this.frames++;},close:()=>{this.sessions.delete(connection.id);}};
        }};
    }
    async synthesize(_text:string,signal?:AbortSignal) {
        this.clips++;
        if(this.clips===this.holdOn && signal && !signal.aborted) {
            this.connection?.send(JSON.stringify({type:"dental_fixture_audio_gate"}));
            await new Promise<void>(resolve=>{
                const release=()=>{
                    signal.removeEventListener("abort",release);
                    this.releaseClip=undefined;
                    resolve();
                };
                this.releaseClip=release;
                signal.addEventListener("abort",release,{once:true});
            });
        }
        if(signal?.aborted) return null;
        const wav=new Uint8Array(524);
        const header=new DataView(wav.buffer);
        const write=(offset:number,label:string)=>wav.set(new TextEncoder().encode(label),offset);
        write(0,"RIFF");header.setUint32(4,wav.length-8,true);write(8,"WAVEfmt ");
        header.setUint32(16,16,true);header.setUint16(20,1,true);header.setUint16(22,1,true);
        header.setUint32(24,24000,true);header.setUint32(28,48000,true);
        header.setUint16(32,2,true);header.setUint16(34,16,true);write(36,"data");header.setUint32(40,wav.length-44,true);
        return wav.buffer;
    }
    async handle(connection:Connection, message:{action?:string;text?:string}, db:D1Database,patientId:string) {
        const session=this.sessions.get(connection.id);
        if(message.action==="arm") {this.holdOn=this.clips+2;this.connection=connection;}
        if(message.action==="hold_next_clip") {this.holdOn=this.clips+1;this.connection=connection;}
        if(message.action==="release_clip") this.releaseClip?.();
        if(message.action==="start") session?.onSpeechStart?.();
        if(message.action==="interim" && typeof message.text==="string") session?.onInterim?.(message.text);
        if(message.action==="final" && typeof message.text==="string") session?.onUtterance?.(message.text);
        if(message.action==="disconnect") session?.onFatalError?.(Error("Injected speech provider disconnect"));
        if(message.action==="check") {
            const count=await db.prepare("SELECT COUNT(*) AS count FROM dental_appointments WHERE patient=?").bind(patientId).first<{count:number}>();
            connection.send(JSON.stringify({type:"dental_fixture_counts",appointments:count?.count,frames:this.frames,starts:this.starts,clips:this.clips}));
        }
    }
}
