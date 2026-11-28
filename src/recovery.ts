export async function boundedRead<T>(operation:(signal:AbortSignal)=>Promise<T>,outer:AbortSignal,milliseconds=20000):Promise<T>{
  if(outer.aborted)throw outer.reason??new DOMException("Interrupted","AbortError");
  const controller=new AbortController(),signal=AbortSignal.any([outer,controller.signal]);
  const timer=setTimeout(()=>controller.abort(new DOMException("Read deadline exceeded","TimeoutError")),milliseconds);
  let remove=()=>{};
  const cancelled=new Promise<never>((_,reject)=>{const abort=()=>reject(signal.reason??new DOMException("Interrupted","AbortError"));if(signal.aborted)abort();else{signal.addEventListener("abort",abort,{once:true});remove=()=>signal.removeEventListener("abort",abort);}});
  try{return await Promise.race([cancelled,operation(signal)]);}finally{clearTimeout(timer);remove();}
}
