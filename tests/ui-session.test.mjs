import test from "node:test";
import assert from "node:assert/strict";
import {ConversationSession,mergeToolEvents} from "../src/ui/conversation-session.ts";

class Client {
  connected=false;status="idle";transcript=[];sent=[];listeners=new Map();starts=0;ends=0;
  connect(){this.connected=true;this.emit("connectionchange",true);}
  disconnect(){this.connected=false;this.ends++;}
  addEventListener(name,fn){if(!this.listeners.has(name))this.listeners.set(name,new Set());this.listeners.get(name).add(fn);}
  removeEventListener(name,fn){this.listeners.get(name)?.delete(fn);}
  emit(name,value){if(name==="statuschange")this.status=value;for(const fn of this.listeners.get(name)??[])fn(value);}
  sendJSON(value){this.sent.push(value);}
  async startCall(){this.starts++;this.emit("statuschange","idle");this.emit("statuschange","listening");}
  endCall(){this.ends++;this.emit("statuschange","idle");}
}
function budget(used=0){const day=new Date().toISOString().slice(0,10);return{day,resetAt:new Date(Date.parse(day+'T00:00:00Z')+86400000).toISOString(),limitNeurons:20000,reservedNeurons:used,baselineNeurons:0,remainingReservationNeurons:20000-used,providerReportedUsage:false};}
function setup(options={}){const values=new Map(),clients=[],requests=[];const storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};const session=new ConversationSession({storage,createClient:()=>{const client=new Client();clients.push(client);return client;},request:async route=>{requests.push(route);return route==='/api/ai-budget'?(options.capacity?options.capacity():Response.json(budget())):Response.json({id:"synthetic-room"});}});return{session,clients,values,requests};}
const history=(revision,messages=[],turns=[])=>({type:"history",revision,messages,turns});

test("React setup-cleanup-setup leaves one client and ignores stale SDK events",async()=>{
  const {session,clients}=setup();await session.start();const old=clients[0];session.dispose();await session.start();
  old.emit("custommessage",history(99,[{role:"assistant",content:"stale room"}]));
  clients[1].emit("custommessage",history(1,[{role:"user",content:"current room"}]));
  assert.deepEqual(session.getSnapshot().messages,[{role:"user",text:"current room"}]);
  assert.equal(old.connected,false);assert.equal([...old.listeners.values()].reduce((sum,set)=>sum+set.size,0),0);session.dispose();
});
test("AI speaking and thinking keep call capture active; only terminal idle ends it",async()=>{
  const {session,clients}=setup();await session.start();await session.startCall();const client=clients[0];
  assert.equal(session.getSnapshot().calling,true);client.emit("statuschange","thinking");client.emit("statuschange","speaking");
  client.emit("interimtranscript","Customer interrupts");assert.equal(session.getSnapshot().calling,true);assert.equal(session.getSnapshot().interim,"Customer interrupts");
  client.emit("statuschange","listening");assert.equal(session.getSnapshot().calling,true);session.endCall();assert.equal(session.getSnapshot().calling,false);session.dispose();
});

test("turning voice off and on preserves the room and completed history",async()=>{
  const {session,clients}=setup();await session.start();await session.startCall();const client=clients[0];
  client.emit("custommessage",history(1,[{role:"assistant",content:"Saved answer"}]));
  session.endCall();
  assert.equal(client.ends,1);
  await session.startCall();
  assert.equal(client.starts,2);
  assert.equal(session.getSnapshot().messages[0].text,"Saved answer");
  session.dispose();
});

test("voice rate limiting leaves the call active and the voice deadline explains the later end",async()=>{
  const {session,clients}=setup();await session.start();await session.startCall();const client=clients[0];
  client.emit("custommessage",history(1,[{role:"assistant",content:"Saved answer"}]));
  client.emit("custommessage",{type:"voice_call_window",durationMs:60000});
  assert.ok(session.getSnapshot().callEndsAt>Date.now()+59000);
  client.emit("custommessage",{type:"turn_rejected",source:"voice",code:"rate_limited",retryAfterMs:16000});
  assert.equal(session.getSnapshot().calling,true);
  assert.match(session.getSnapshot().error,/10 new requests per minute.*16 seconds/);
  assert.equal(client.ends,0);
  client.emit("custommessage",{type:"voice_call_timeout",durationMs:60000});client.emit("statuschange","idle");
  assert.equal(session.getSnapshot().calling,false);
  assert.equal(session.getSnapshot().callEndsAt,undefined);
  assert.match(session.getSnapshot().error,/60-second call ended.*16 seconds/);
  assert.equal(session.getSnapshot().messages[0].text,"Saved answer");
  assert.equal(client.sent.length,0);session.dispose();
});

test("the hosted DeepSeek preview accepts and explains a five-minute deadline",async()=>{
  const {session,clients}=setup();
  await session.start();
  await session.startCall();
  const client=clients[0];
  client.emit("custommessage",{type:"voice_call_window",durationMs:301000});
  assert.equal(session.getSnapshot().callEndsAt,undefined);
  client.emit("custommessage",{type:"support_config",config:{
    brand:"Demo Dental Clinic",product:"Appointments",language:"en",dentalPreview:"live-deepseek"
  }});
  assert.equal(session.getSnapshot().supportConfig.dentalPreview, "live-deepseek");
  client.emit("custommessage",{type:"voice_call_window",durationMs:300000});
  assert.ok(session.getSnapshot().callEndsAt>Date.now()+299000);
  client.emit("custommessage",{type:"voice_call_timeout",durationMs:300000});
  assert.match(session.getSnapshot().error,/5-minute call ended/);
  session.dispose();
});

test("voice diagnostics distinguish microphone, transport, transcription and durable receipt",async()=>{
  const {session,clients}=setup();await session.start();const client=clients[0];
  client.emit("custommessage",{type:"support_config",voiceDiagnosticsEnabled:true});
  await session.startCall();
  const initial=session.getSnapshot().voiceProgress;
  assert.equal(initial.microphone,"Microphone acquired");
  assert.deepEqual(client.sent.map(s=>s.stage),["clicked","microphone_ready"]);
  client.emit("audiolevelchange",0.08);client.emit("audiolevelchange",0.09);
  assert.equal(client.sent.filter(s=>s.stage==="audio_signal").length,1);
  assert.ok(client.sent.every(s=>s.attemptId===initial.id));
  client.emit("custommessage",{type:"voice_progress",stage:"server_received"});
  assert.match(session.getSnapshot().voiceProgress.connection,/received by server/);
  client.emit("custommessage",{type:"voice_call_window",durationMs:300000});
  assert.equal(session.getSnapshot().voiceProgress.connection,"Speech service connected");
  client.emit("custommessage",{type:"voice_progress",stage:"speech_detected"});
  client.emit("interimtranscript","Synthetic fixture speech");
  assert.equal(session.getSnapshot().voiceProgress.transcription,"Partial transcript received");
  client.emit("custommessage",{type:"voice_progress",stage:"transcript_final"});
  assert.equal(session.getSnapshot().voiceProgress.receipt,"Waiting for final transcript");
  client.emit("custommessage",{type:"turn_ack",source:"voice",requestId:"test-request"});
  assert.equal(session.getSnapshot().voiceProgress.receipt,"Accepted · test-request");
  client.emit("custommessage",{type:"voice_progress",stage:"input_saved",requestId:"test-request"});
  assert.equal(session.getSnapshot().voiceProgress.receipt,"Saved · test-request");
  session.endCall();
  assert.equal(session.getSnapshot().voiceProgress.receipt,"Saved · test-request");
  session.dispose();
});

test("a denied microphone remains visible without indicating transcription or server receipt",async()=>{
  const {session,clients}=setup();await session.start();const client=clients[0];
  client.emit("custommessage",{type:"support_config",voiceDiagnosticsEnabled:true});
  client.startCall=async()=>{throw new DOMException("Denied","NotAllowedError");};
  await session.startCall();
  assert.equal(session.getSnapshot().voiceProgress.microphone,"Permission blocked");
  assert.equal(session.getSnapshot().voiceProgress.transcription,"Waiting for speech");
  assert.equal(session.getSnapshot().voiceProgress.receipt,"Waiting for final transcript");
  assert.deepEqual(client.sent.map(s=>s.stage),["clicked","permission_blocked"]);
  session.dispose();
});

test("the hosted English-only client keeps a Japanese-script draft off the network", async () => {
  const {session,clients}=setup();
  await session.start();
  const client=clients[0];
  client.emit("custommessage",{type:"support_config",config:{
    brand:"Demo Dental Clinic",product:"Appointments",language:"en",dentalPreview:"live-deepseek",englishOnly:true
  }});
  assert.equal(session.getSnapshot().supportConfig.englishOnly,true);
  assert.equal(session.sendText("Can I book \u6728\u66dc\u65e5?"),false);
  assert.match(session.getSnapshot().error,/Please try again in English/);
  assert.equal(client.sent.length,0);
  session.dispose();
});

test("an interrupted partial reply yields to the corrected turn without ending capture or replaying either turn",async()=>{
  const {session,clients}=setup();await session.start();await session.startCall();const client=clients[0];
  client.emit("statuschange","speaking");client.transcript=[{role:"assistant",text:"Partial old answer"}];client.emit("transcriptchange");assert.equal(session.getSnapshot().streamingAssistant,"Partial old answer");
  client.emit("interimtranscript","The annual trial subscription.");client.emit("statuschange","listening");
  client.emit("custommessage",history(1,[{role:"user",content:"Original question"},{role:"user",content:"The annual trial subscription."}],[{requestId:"old",status:"interrupted"},{requestId:"new",status:"pending"}]));
  assert.equal(session.getSnapshot().calling,true);assert.equal(session.getSnapshot().streamingAssistant,"");assert.equal(session.getSnapshot().processing,true);assert.equal(client.ends,0);
  client.emit("statuschange","speaking");client.transcript=[{role:"assistant",text:"The deadline is 14 days."}];client.emit("transcriptchange");
  client.emit("custommessage",history(2,[{role:"user",content:"Original question"},{role:"user",content:"The annual trial subscription."},{role:"assistant",content:"The deadline is 14 days."}],[{requestId:"old",status:"interrupted"},{requestId:"new",status:"completed"}]));client.emit("statuschange","listening");
  assert.equal(session.getSnapshot().calling,true);assert.equal(session.getSnapshot().processing,false);assert.equal(session.getSnapshot().messages.at(-1).text,"The deadline is 14 days.");assert.equal(client.sent.length,0);assert.equal(client.ends,0);session.dispose();
});
test("chat reload/reconnect reuses the same request ID exactly once per connection",async()=>{
  const {session,clients,values}=setup();await session.start();const client=clients[0];assert.equal(session.sendText("Synthetic question"),true);
  const request=client.sent[0];assert.equal(session.sendText("second"),false);client.emit("custommessage",history(1));client.emit("custommessage",history(1));assert.equal(client.sent.length,1);
  client.connected=false;client.emit("connectionchange",false);client.connected=true;client.emit("connectionchange",true);client.emit("custommessage",history(2));client.emit("custommessage",history(2));assert.equal(client.sent.length,2);assert.deepEqual(client.sent[1],request);
  client.emit("custommessage",history(3,[{role:"user",content:request.text},{role:"assistant",content:"Saved answer"}],[{requestId:request.requestId,status:"completed"}]));
  assert.equal(session.getSnapshot().pendingChat,undefined);assert.equal(values.size,0);client.emit("custommessage",history(2));assert.equal(session.getSnapshot().messages.length,2);session.dispose();
});
test("pending receipts block replay; rejected input is restored; interrupted work never auto-retries",async()=>{
  const {session,clients,values}=setup();values.set("loopp-pending-synthetic-room",JSON.stringify({requestId:"saved-id",text:"restore me"}));await session.start();const client=clients[0];
  client.emit("custommessage",history(1,[],[{requestId:"saved-id",status:"pending"}]));assert.equal(client.sent.length,0);
  client.emit("custommessage",history(2,[],[{requestId:"saved-id",status:"completed"}]));
  session.sendText("restore this");const rejected=client.sent.at(-1);
  client.emit("custommessage",{type:"turn_rejected",requestId:rejected.requestId,code:"busy"});assert.equal(session.getSnapshot().draft,"restore this");assert.equal(values.has("loopp-pending-synthetic-room"),false);
  session.dispose();await session.start();assert.equal(session.readDraft(),"restore this");
  const reconnected=clients.at(-1);reconnected.emit("custommessage",history(3));session.sendText("restore this");const id=reconnected.sent.at(-1).requestId;
  reconnected.emit("custommessage",history(4,[],[{requestId:id,status:"interrupted"}]));reconnected.emit("custommessage",history(5));assert.equal(reconnected.sent.length,1);assert.match(session.getSnapshot().error,/not replayed/);session.dispose();
});
test("chat keeps the draft until matching server acceptance and explains rejections", async () => {
  const {session, clients} = setup();
  await session.start();
  const client = clients[0];
  session.rememberDraft("  Keep this text  ");
  assert.ok(session.sendText(session.readDraft()));
  const first = client.sent.at(-1);
  assert.equal(session.getSnapshot().chatDelivery.status, "waiting");
  client.emit("custommessage", {type:"turn_ack",requestId:crypto.randomUUID()});
  assert.equal(session.readDraft(), "  Keep this text  ");
  client.emit("custommessage", {type:"turn_rejected",source:"chat",requestId:first.requestId,code:"busy"});
  assert.equal(session.readDraft(), "  Keep this text  ");
  assert.match(session.getSnapshot().chatDelivery.reason, /Another turn is finishing/);
  assert.equal(session.getSnapshot().chatDelivery.status, "rejected");
  assert.ok(session.sendText(session.readDraft()));
  const second = client.sent.at(-1);
  client.emit("custommessage", {type:"turn_ack",requestId:second.requestId});
  assert.deepEqual(session.getSnapshot().chatDelivery, {requestId:second.requestId,status:"accepted"});
  assert.equal(session.readDraft(), "");
  assert.ok(session.getSnapshot().pendingChat, "Acceptance alone does not finish the turn");
  session.dispose();
});
test("missing acknowledgement keeps the input and retries with the same request ID", async ({mock}) => {
  mock.timers.enable({apis:["setTimeout"]});
  const {session, clients} = setup();
  await session.start();
  const client = clients[0];
  session.sendText("Wait for server confirmation");
  const request = client.sent.at(-1);
  mock.timers.tick(5000);
  assert.deepEqual(client.sent, [request,{type:"history_request"}]);
  assert.equal(session.getSnapshot().chatDelivery.status, "unconfirmed");
  assert.match(session.getSnapshot().chatDelivery.reason, /No server confirmation/);
  assert.equal(session.readDraft(), request.text);
  session.retryChat();
  assert.deepEqual(client.sent.at(-1), request);
  client.emit("custommessage", history(1,[],[{requestId:request.requestId,status:"completed"}]));
  assert.equal(session.getSnapshot().chatDelivery.status, "accepted");
  assert.equal(session.readDraft(), "");
  session.dispose();
});
test("unauthorized allowance check opens sign-in and carries the unsent draft", async () => {
  let expired = false;
  const {session, clients} = setup({capacity:()=>expired ? new Response(null,{status:401}) : Response.json(budget())});
  await session.start();
  session.rememberDraft("An unsent follow-up");
  expired = true;
  await session.refreshCapacity();
  assert.equal(session.getSnapshot().authenticated, false);
  assert.match(session.getSnapshot().error, /preview session expired/);
  assert.equal(clients[0].connected, false);
  assert.equal(session.readDraft(), "An unsent follow-up");
  expired = false;
  await session.login("fixture");
  assert.equal(session.getSnapshot().authenticated, true);
  assert.equal(session.readDraft(), "An unsent follow-up");
  assert.equal(clients.flatMap(client=>client.sent).length, 0);
  session.dispose();
});
test("disconnection, a transport exception and expiry keep the message", async () => {
  const {session, clients} = setup();
  await session.start();
  const client = clients[0];
  session.rememberDraft("Draft after a socket failure");
  client.connected = false;
  client.emit("connectionchange", false);
  assert.equal(session.sendText(session.readDraft()), false);
  assert.match(session.getSnapshot().error, /disconnected/i);
  assert.equal(session.readDraft(), "Draft after a socket failure");
  client.connected = true;
  client.emit("connectionchange", true);
  client.sendJSON = () => { throw Error("socket closed"); };
  session.sendText(session.readDraft());
  assert.match(session.getSnapshot().chatDelivery.reason, /browser could not send/i);
  client.emit("custommessage", {type:"session_expired"});
  assert.match(session.getSnapshot().error, /expired before delivery was confirmed/i);
  assert.equal(session.readDraft(), "Draft after a socket failure");
  session.dispose();
});
test("action confirmation remains explicit, serialized and receipt-reconciled",async()=>{
  const {session,clients}=setup();await session.start();const client=clients[0];await session.startCall();session.confirm("proposal");assert.equal(client.sent.length,0);session.endCall();
  session.confirm("proposal");session.confirm("proposal");assert.equal(client.sent.length,1);assert.equal(client.sent[0].confirmed,true);
  client.emit("custommessage",history(1,[],[{requestId:client.sent[0].requestId,status:"completed"}]));assert.equal(session.getSnapshot().pendingAction,undefined);session.dispose();
});
test("live tool events reconcile with saved history without duplicate or reversed outcomes",async()=>{
  const {session,clients}=setup();await session.start();const client=clients[0];
  const start={type:"tool_event",requestId:"synthetic-request",chainId:"synthetic-chain",invocationId:"synthetic-invocation",name:"verify_customer_account",phase:"start",at:1,elapsedMs:0,summary:{}};
  const done={...start,phase:"completed",at:2,elapsedMs:1,summary:{contractStatus:"active"}};
  client.emit("custommessage",start);assert.equal(session.getSnapshot().toolEvents[0].phase,"start");
  client.emit("custommessage",done);client.emit("custommessage",history(1,[],[{requestId:"synthetic-request",status:"completed",evidence:{toolEvents:[start,done],kind:"workflow_review",usage:{inputTokens:20,outputTokens:5}}}]));
  assert.equal(session.getSnapshot().toolEvents.length,1);assert.equal(session.getSnapshot().toolEvents[0].phase,"completed");
  assert.deepEqual(mergeToolEvents([done],[start]),[done]);session.dispose();
  await session.start();clients.at(-1).emit("custommessage",history(1,[],[{requestId:"synthetic-request",status:"completed",evidence:{usage:{inputTokens:20,outputTokens:5},kind:"workflow_review"}}]));assert.deepEqual(session.getSnapshot().usage[0].usage,{inputTokens:20,outputTokens:5});session.dispose();
});
test("uncertain actions stay blocked until an authoritative receipt arrives; status refresh makes no new action",async()=>{
  const {session,clients}=setup();await session.start();const client=clients[0];
  client.emit("custommessage",{type:"observability",snapshot:{turns:[{requestId:"unknown",source:"action",proposalId:"proposal",status:"outcome_unknown"}],speechCalls:[],sdkMetrics:[]}});
  session.confirm("proposal");assert.equal(client.sent.length,0);session.refreshActionStatus();assert.deepEqual(client.sent,[{type:"history_request"}]);
  client.emit("custommessage",{type:"workflow",proposals:[],receipts:[{proposal_id:"proposal",receipt_id:"saved-receipt"}]});assert.equal(session.actionNeedsReconciliation("proposal"),false);session.dispose();
});

test("trusted runtime brand/product configuration reaches the current React session",async()=>{
  const {session,clients}=setup();await session.start();clients[0].emit("custommessage",{type:"support_config",config:{brand:"NebulaDock",product:"Cargo support",language:"en-US"}});assert.deepEqual(session.getSnapshot().supportConfig,{brand:"NebulaDock",product:"Cargo support",language:"en-US"});session.dispose();
});

test("knowledge handoff confirmation uses its own protocol and reconciles queued status without replay",async()=>{
  const {session,clients}=setup();await session.start();const client=clients[0],proposal=crypto.randomUUID();
  session.confirmKnowledge(proposal);const sent=client.sent[0];assert.equal(sent.type,"policy_handoff_confirm");assert.equal(sent.confirmed,true);assert.equal(sent.proposalId,proposal);
  client.emit("custommessage",{...history(1,[],[{requestId:sent.requestId,status:"completed"}]),knowledgeReviews:[{id:proposal,status:"queued",ticketId:"synthetic-ticket",checks:{candidateCount:0,verifiedCount:0}}]});assert.equal(session.getSnapshot().pendingAction,undefined);assert.equal(session.getSnapshot().knowledgeReviews[0].status,"queued");
  client.emit("custommessage",history(2));assert.equal(client.sent.length,1);session.dispose();
});

test("budget warning becomes a blocked AI state while saved history and explicit actions remain usable",async()=>{
  let used=16000;const {session,clients,requests}=setup({capacity:()=>Response.json(budget(used))});await session.start();const client=clients[0];
  assert.equal(session.getSnapshot().capacity.remainingReservationNeurons,4000);
  used=20000;await session.refreshCapacity();const before=client.sent.length;
  assert.equal(session.sendText('Do not send this to AI'),false);await session.startCall();
  assert.equal(client.sent.length,before);assert.equal(client.starts,0);assert.match(session.getSnapshot().error,/not enough of today’s AI allowance to start a voice call/);
  client.emit('custommessage',history(1,[{role:'assistant',content:'Saved policy answer'}]));
  assert.equal(session.getSnapshot().messages[0].text,'Saved policy answer');
  session.confirm('already-reviewed-proposal');assert.equal(client.sent.at(-1).type,'action_confirm');assert.equal(client.sent.at(-1).confirmed,true);
  assert.ok(requests.every(x=>x==='/api/session'||x==='/api/ai-budget'));session.dispose();
});

test("a budget pause ends capture and explains whether the saved answer is available",async()=>{
  const {session,clients}=setup();await session.start();await session.startCall();const client=clients[0];
  session.rememberDraft("Unsent follow-up");
  client.emit("custommessage",history(1,[{role:"user",content:"Saved question"},{role:"assistant",content:"Saved answer"}]));
  client.emit("custommessage",{type:"voice_budget_pause",answerAvailable:true});
  assert.equal(session.getSnapshot().calling,false);
  assert.match(session.getSnapshot().error,/reply is available/i);
  assert.deepEqual(session.getSnapshot().messages.map(v=>v.text),["Saved question","Saved answer"]);
  assert.equal(session.readDraft(),"Unsent follow-up");session.dispose();
});

test("failed or malformed capacity status pauses new AI without losing a draft or existing microphone capture",async()=>{
  let fail=false;const {session,clients}=setup({capacity:()=>fail?new Response('Unavailable',{status:503}):Response.json(budget())});
  await session.start();await session.startCall();const client=clients[0];client.emit('statuschange','speaking');fail=true;await session.refreshCapacity();
  assert.equal(session.getSnapshot().capacity,undefined);assert.equal(session.getSnapshot().calling,true);assert.equal(client.ends,0);
  assert.equal(session.sendText('Keep this draft'),false);assert.equal(session.getSnapshot().pendingChat,undefined);assert.equal(client.sent.length,0);
  session.endCall();assert.equal(session.getSnapshot().calling,false);session.dispose();
  const bad=setup({capacity:()=>Response.json({id:'not-a-budget'})});await bad.session.start();assert.equal(bad.session.sendText('blocked'),false);bad.session.dispose();
});

test("late capacity response from a disposed room cannot replace a newer room's status",async()=>{
  let release,hold=false;const {session}=setup({capacity:()=>hold?new Promise(resolve=>{release=()=>resolve(Response.json(budget(20000)));}):Response.json(budget())});
  await session.start();hold=true;const old=session.refreshCapacity();session.dispose();hold=false;await session.start();
  assert.equal(session.getSnapshot().capacity.remainingReservationNeurons,20000);release();await old;
  assert.equal(session.getSnapshot().capacity.remainingReservationNeurons,20000);session.dispose();
});
test("click activation reaches the official SDK synchronously without awaiting a budget fetch",async()=>{
 const {session,clients,requests}=setup();await session.start();const before=requests.length;
 const pending=session.startCall();assert.equal(clients[0].starts,1);assert.equal(requests.length,before);await pending;session.dispose();
});
test("an unknown capacity refresh never starts a delayed microphone after the click or a close",async()=>{
 let ok=false,release;const {session,clients}=setup({capacity:()=>!ok?new Response('Unavailable',{status:503}):new Promise(resolve=>{release=()=>resolve(Response.json(budget()));})});
 await session.start();ok=true;await session.startCall();assert.equal(clients[0].starts,0);session.endCall();release();await session.refreshCapacity();assert.equal(clients[0].starts,0);assert.equal(session.getSnapshot().calling,false);session.dispose();
});
test("an unfinished microphone startup stops at a bounded deadline and a late resolution cannot revive it",async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const {session,clients}=setup();await session.start();let release;
 clients[0].startCall=()=>{clients[0].starts++;return new Promise(resolve=>{release=resolve;});};
 const pending=session.startCall();assert.equal(session.getSnapshot().voiceStarting,true);assert.equal(session.getSnapshot().microphoneSetupPending,true);
 t.mock.timers.tick(8000);assert.equal(session.getSnapshot().calling,true);
 t.mock.timers.tick(22000);await pending;
 assert.equal(session.getSnapshot().calling,false);assert.equal(clients[0].ends,1);assert.match(session.getSnapshot().error,/setup timed out/);
 await session.startCall();assert.equal(clients[0].starts,1);assert.equal(session.getSnapshot().microphoneSetupPending,true);
 release();await Promise.resolve();assert.equal(session.getSnapshot().calling,false);assert.equal(session.getSnapshot().microphoneSetupPending,false);
 assert.match(session.getSnapshot().error,/previous microphone request has ended.*Start voice call/i);
 clients[0].startCall=async()=>{clients[0].starts++;clients[0].emit("statuschange","listening");};
 await session.startCall();assert.equal(clients[0].starts,2);assert.equal(session.getSnapshot().calling,true);session.dispose();
});

test("closing a text-only presentation invalidates voice admission without cancelling accepted text",async()=>{
 const {session,clients}=setup();await session.start();const client=clients[0];session.sendText('Keep this accepted text turn');const request=client.sent[0];
 session.endCall();assert.equal(client.ends,0);assert.equal(client.sent.length,1);assert.equal(session.getSnapshot().pendingChat.requestId,request.requestId);
 client.emit('custommessage',history(1,[{role:'user',content:request.text},{role:'assistant',content:'Saved answer'}],[{requestId:request.requestId,status:'completed'}]));
 assert.equal(session.getSnapshot().pendingChat,undefined);assert.equal(session.getSnapshot().messages.at(-1).text,'Saved answer');session.dispose();
});

test("local capture stays in connecting state until the voice service acknowledges or times out", async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {session,clients}=setup();await session.start();
 clients[0].startCall=async()=>{clients[0].starts++;};
 await session.startCall();assert.equal(session.getSnapshot().voiceStarting,true);
 t.mock.timers.tick(8000);
 assert.match(session.getSnapshot().error,/voice service did not finish connecting/);
 assert.equal(clients[0].ends,1);assert.equal(session.getSnapshot().calling,false);
 clients[0].emit('statuschange','listening');assert.equal(session.getSnapshot().calling,false);
 await session.startCall();clients[0].emit('statuschange','listening');t.mock.timers.tick(8000);
 assert.equal(session.getSnapshot().voiceStarting,false);assert.equal(session.getSnapshot().calling,true);
 session.dispose();
});

test("voice greeting is call guidance, not a saved turn, and clears for the user's question",async()=>{
 const {session,clients}=setup();await session.start();const client=clients[0];
 client.emit('custommessage',{type:'voice_greeting'});assert.equal(session.getSnapshot().callGreeting,undefined);
 await session.startCall();client.emit('custommessage',{type:'voice_greeting'});
 assert.equal(session.getSnapshot().callGreeting,'ready');assert.deepEqual(session.getSnapshot().messages,[]);
 client.emit('custommessage',{type:'voice_greeting_unavailable'});assert.equal(session.getSnapshot().callGreeting,'unavailable');
 client.emit('custommessage',{type:'voice_input_incomplete'});assert.equal(session.getSnapshot().voiceInputIncomplete,true);
 client.emit('custommessage',{type:'turn_ack',source:'voice'});assert.equal(session.getSnapshot().callGreeting,undefined);
 assert.equal(session.getSnapshot().voiceInputIncomplete,false);
 session.dispose();
});

test("socket closure releases an active official call and never silently redials on reconnect",async()=>{
 const {session,clients}=setup();await session.start();await session.startCall();const client=clients[0];
 client.emit('statuschange','speaking');client.emit('interimtranscript','Pending correction');client.connected=false;client.emit('connectionchange',false);
 assert.equal(client.ends,1);assert.equal(session.getSnapshot().calling,false);assert.equal(session.getSnapshot().voiceStarting,false);assert.equal(session.getSnapshot().interim,'');assert.match(session.getSnapshot().error,/Voice connection was lost/);
 client.connected=true;client.emit('connectionchange',true);assert.equal(client.starts,1);assert.equal(session.getSnapshot().calling,false);session.dispose();
});

test("call allowance rejection is explicit and cannot be mistaken for a Qwen generation failure",async()=>{
 const {session,clients}=setup();await session.start();const client=clients[0];
 client.startCall=async()=>{client.starts++;client.emit('custommessage',{type:'voice_admission_rejected',code:'call_allowance'});client.emit('error','Voice call was rejected');};
 await session.startCall();assert.equal(session.getSnapshot().calling,false);assert.match(session.getSnapshot().error,/voice-start allowance/);assert.equal(client.sent.length,0);assert.equal(client.starts,1);session.dispose();
});

test("waveform level subscription reuses official SDK input and never requests a second microphone",async()=>{
 const {session,clients}=setup();await session.start();const levels=[],unsubscribe=session.subscribeAudioLevel(level=>levels.push(level));const client=clients[0];
 client.emit('audiolevelchange',0.15);client.emit('audiolevelchange',2);client.emit('audiolevelchange',NaN);assert.deepEqual(levels,[0.15,1,0]);assert.equal(session.getAudioLevel(),0);
 unsubscribe();client.emit('audiolevelchange',0.3);assert.deepEqual(levels,[0.15,1,0]);session.endCall();assert.equal(session.getAudioLevel(),0);session.dispose();
});
