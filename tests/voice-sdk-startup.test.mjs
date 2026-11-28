import test from 'node:test';
import assert from 'node:assert/strict';
import {VoiceClient} from 'agents/voice/client';

// Exercise the actual pinned SDK with deferred browser primitives. No provider,
// hardware microphone or alternative capture implementation is used by the app.
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};};
const until=async predicate=>{for(let i=0;i<30;i++){if(predicate())return;await new Promise(setImmediate);}throw Error('SDK did not reach expected local phase');};
function environment(inputs,workletGates=[]){
 const saved=[],contexts=[],nodes=[],streams=[],revoked=[],errors=[];let requests=0;
 const replace=(object,key,value)=>{saved.push([object,key,Object.getOwnPropertyDescriptor(object,key)]);Object.defineProperty(object,key,{configurable:true,writable:true,value});};
 const stream=()=>{const track={readyState:'live',stop(){this.readyState='ended';}};const value={getTracks:()=>[track]};streams.push(value);return value;};
 class Context{
  state='running';destination={};
  constructor(){contexts.push(this);this.audioWorklet={addModule:async()=>{const gate=workletGates.shift();if(gate)await gate;}};}
  async resume(){this.state='running';}async close(){this.state='closed';}
  createMediaStreamDestination(){return{stream:{getTracks:()=>[]}};}
  createMediaStreamSource(){return{connect(){},disconnect(){}};}
 }
 class Audio{async play(){}pause(){} }
 class Worklet{port={};constructor(){nodes.push(this);}connect(){}disconnect(){this.disconnected=true;}}
 replace(globalThis,'AudioContext',Context);replace(globalThis,'AudioWorkletNode',Worklet);replace(globalThis,'Audio',Audio);
 replace(globalThis.navigator,'mediaDevices',{getUserMedia:()=>{const next=inputs[requests++];return typeof next==='function'?next():next;}});
 replace(URL,'createObjectURL',()=>`blob:local-${Math.random()}`);replace(URL,'revokeObjectURL',value=>revoked.push(value));
 const transport={connected:false,json:[],binary:[],onopen:null,onclose:null,onerror:null,onmessage:null,
  connect(){this.connected=true;this.onopen?.();},disconnect(){this.connected=false;},sendJSON(data){this.json.push(data);},sendBinary(data){this.binary.push(data);}};
 const client=new VoiceClient({agent:'synthetic',transport});client.addEventListener('error',error=>{if(error)errors.push(error);});client.connect();
 return{client,transport,contexts,nodes,streams,revoked,errors,stream,get requests(){return requests;},restore(){client.disconnect();for(const [object,key,descriptor]of saved.reverse()){if(descriptor)Object.defineProperty(object,key,descriptor);else delete object[key];}}};
}

test('actual SDK late permission after End stops returned tracks before creating a worklet',async()=>{
 const permission=deferred(),e=environment([permission.promise]);try{
  const pending=e.client.startCall();await until(()=>e.requests===1);e.client.endCall();const returned=e.stream();permission.resolve(returned);await pending;
  assert.equal(returned.getTracks()[0].readyState,'ended');assert.equal(e.nodes.length,0);assert.equal(e.transport.binary.length,0);assert.ok(e.contexts.every(c=>c.state==='closed'));assert.deepEqual(e.errors,[]);
  assert.equal(e.transport.json.filter(message=>message.type==="start_call").length,0);
 }finally{e.restore();}
});

test('actual SDK sends no admission before capture, after denial, or on reconnect',async()=>{
 const permission=deferred();let allowed;
 const e=environment([permission.promise,()=>Promise.resolve(allowed)]);
 const starts=()=>e.transport.json.filter(message=>message.type==="start_call").length;
 try{
  const failed=e.client.startCall();await until(()=>e.requests===1);assert.equal(starts(),0);
  e.transport.onopen();assert.equal(starts(),0);
  permission.reject(new DOMException('Test permission denied','NotAllowedError'));
  await assert.rejects(failed,{name:'NotAllowedError'});assert.equal(starts(),0);
  e.client.endCall();
  allowed=e.stream();await e.client.startCall();assert.equal(starts(),1);
  e.transport.onopen();assert.equal(starts(),1);
  e.client.endCall();assert.equal(allowed.getTracks()[0].readyState,'ended');
 }finally{e.restore();}
});

test('actual SDK late granted or denied old permission cannot corrupt a newer call',async()=>{
 for(const denied of [false,true]){const permission=deferred();let current;const e=environment([permission.promise,()=>Promise.resolve(current)]);try{
  const old=e.client.startCall();await until(()=>e.requests===1);e.client.endCall();current=e.stream();await e.client.startCall();const worklet=e.nodes.at(-1);
  if(denied)permission.reject(new DOMException('Synthetic denied old request','NotAllowedError'));else permission.resolve(e.stream());await old;
  assert.equal(current.getTracks()[0].readyState,'live');assert.equal(worklet.disconnected,undefined);assert.deepEqual(e.errors,[]);
  worklet.port.onmessage({data:{type:'audio',samples:new Float32Array([0,0])}});assert.equal(e.transport.binary.length,1);
  e.client.endCall();worklet.port.onmessage({data:{type:'audio',samples:new Float32Array([1,1])}});assert.equal(e.transport.binary.length,1);assert.ok(e.streams.every(s=>s.getTracks()[0].readyState==='ended'));
 }finally{e.restore();}}
});

test('actual SDK cancellation during worklet registration revokes the URL and preserves newer capture',async()=>{
 const module=deferred();let oldStream,current;const e=environment([()=>Promise.resolve(oldStream),()=>Promise.resolve(current)],[module.promise]);try{
  oldStream=e.stream();const old=e.client.startCall();await until(()=>e.requests===1&&e.contexts.length===1&&e.streams[0].getTracks()[0].readyState==='live');
  await new Promise(setImmediate);e.client.endCall();current=e.stream();await e.client.startCall();module.resolve();await old;
  assert.equal(oldStream.getTracks()[0].readyState,'ended');assert.equal(current.getTracks()[0].readyState,'live');assert.equal(e.nodes.length,1);assert.equal(e.revoked.length,2);
  e.client.endCall();assert.equal(current.getTracks()[0].readyState,'ended');assert.deepEqual(e.errors,[]);
 }finally{module.resolve();e.restore();}
});
