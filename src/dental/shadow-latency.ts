import {modelJSON} from "./agent-intent.ts";

type Attempt = {attempt:number; offsetMs:number; model?:string; bindingMs?:number; usage?:unknown; failed?:boolean; won?:boolean};
type Stage = {stage:string; ms:number; attempts:Attempt[]};

// Only used by the recording shadow planner; one budget covers all stages of a turn.
export function recordingInference(stages:Stage[], now=Date.now()) {
    const deadline=now+4500;
    const infer:typeof modelJSON=async(ai,prompt,input,signal,limit,deepSeek=false)=>{
        const payload=input as {numberedChoices?:unknown;validationError?:string};
        const stage:Stage={stage:payload.numberedChoices?"selection":payload.validationError?"repair":"interpret",ms:0,attempts:[]};
        stages.push(stage);
        const start=Date.now();
        try {
            const winner=await responsiveInference(async(attemptSignal,attempt)=>{
                const entry:Attempt={attempt,offsetMs:Date.now()-start};
                stage.attempts.push(entry);
                const observed={run:async(model:string,body:object,options:object)=>{
                    entry.model=model;
                    const began=Date.now();
                    try {
                        const run=ai.run.bind(ai) as (model:string,body:object,options:object)=>Promise<{usage?:unknown}>;
                        const value=await run(model,deepSeek?body:{...body,temperature:0,reasoning_effort:null},options);
                        entry.usage=value.usage;
                        return value;
                    } catch(error){entry.failed=true;throw error;}
                    finally {entry.bindingMs=Date.now()-began;}
                }};
                const raw=await modelJSON(observed as unknown as Ai,prompt,input,attemptSignal,limit,deepSeek);
                if(!raw)throw Error("empty_inference");
                return {raw,entry};
            },signal,deadline,500);
            winner.entry.won=true;
            return winner.raw;
        } finally {stage.ms=Date.now()-start;}
    };
    return infer;
}

// Read-only model inference only. Never wrap a booking operation with this helper.
export async function responsiveInference<T>(
    run:(signal:AbortSignal, attempt:number)=>Promise<T>,
    signal:AbortSignal, deadline:number, hedgeAfter=1000
):Promise<T> {
    signal.throwIfAborted();
    const remaining=deadline-Date.now();
    if(remaining<=0) throw Error("planner_deadline");
    const stop=new AbortController();
    const combined=AbortSignal.any([signal,stop.signal]);
    let hedge:ReturnType<typeof setTimeout>|undefined;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const onAbort=()=>stop.abort(signal.reason);
    signal.addEventListener("abort",onAbort,{once:true});
    try {
        return await new Promise<T>((resolve,reject)=>{
            let launched=0,failed=0;
            function attempt(){
                if(combined.aborted||launched>=2)return;
                const index=++launched;
                void Promise.resolve().then(()=>run(combined,index)).then(resolve,error=>{
                    failed++;
                    if(combined.aborted) return;
                    if(launched===1) attempt();
                    else if(failed===2)reject(error);
                });
            }
            combined.addEventListener("abort",()=>reject(combined.reason),{once:true});
            timer=setTimeout(()=>stop.abort(Error("planner_deadline")),remaining);
            if(remaining>hedgeAfter)hedge=setTimeout(attempt,hedgeAfter);
            attempt();
        });
    } finally {
        clearTimeout(hedge);
        clearTimeout(timer);
        signal.removeEventListener("abort",onAbort);
        stop.abort();
    }
}
