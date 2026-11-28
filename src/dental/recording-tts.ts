export async function recordingSpeech(fetchAudio:()=>Promise<Response>,signal:AbortSignal|undefined,
    report:(attempt:number,status:number)=>void) {
    for(let attempt=1;attempt<=2;attempt++) {
        signal?.throwIfAborted();
        const response=await fetchAudio();
        report(attempt,response.status);
        if(response.ok)return response.arrayBuffer();
        await response.body?.cancel();
        const retryAfter=response.headers.get("Retry-After");
        const delay=retryAfter===null?200:Number(retryAfter)*1000;
        if(attempt===2 || !(response.status===429 || response.status>=500) ||
            !Number.isFinite(delay)||delay<0||delay>1500)break;
        await new Promise(resolve=>setTimeout(resolve,delay));
    }
    return null;
}
