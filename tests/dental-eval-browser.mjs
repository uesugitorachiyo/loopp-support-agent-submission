import { checkDentalVoice } from "./dental-eval-voice.mjs";
import { checkLocalVoiceBooking } from "./dental-eval-local-voice.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import WireSocket from "ws";

const root = fileURLToPath(new URL("../", import.meta.url));
const serve = process.argv.includes("--serve");
const localQwen = process.argv.includes("--local-qwen");
const systemClock = serve || process.argv.includes("--system-clock");
const longConversation = process.argv.includes("--long-conversation");
const checkClinicCalendar = process.argv.includes("--check-clinic-calendar");
const checkConcurrency = process.argv.includes("--check-concurrency");
const hostedLoom = process.argv.includes("--check-hosted-loom");
const hostedReset = process.argv.includes("--check-hosted-reset");
const localSpeech = localQwen ? process.env.LOOPP_LOCAL_SPEECH_URL : undefined;
const browserSpeechFile = process.env.LOOPP_VOICE_WAV ? resolve(process.env.LOOPP_VOICE_WAV) : undefined;
const voiceBookingFiles = process.env.LOOPP_VOICE_BOOKING_FILES;
const weekdayVoiceCheck = process.argv.includes("--voice-weekday-check");
if (localQwen && process.argv.includes("--voice")) throw Error("--voice runs the scripted voice regression. Use LOOPP_VOICE_WAV or LOOPP_VOICE_BOOKING_FILES for local speech.");
if ((browserSpeechFile || voiceBookingFiles) && !localSpeech && !hostedLoom) throw Error("Set LOOPP_LOCAL_SPEECH_URL for local voice tests.");
if (weekdayVoiceCheck && (!voiceBookingFiles || !systemClock)) throw Error("--voice-weekday-check requires WAV fixtures and --system-clock.");
const fixtureOperatorCode=randomUUID();
const previewCode = "offline-preview";
const workerEntry = join(root, "tests", "dental-eval-worker.ts");
const assets = join(root, "dist", "client");
const node = process.execPath;
const directory = await mkdtemp(join(await realpath(tmpdir()), "loopp-dental-browser-"));
const children = [];
const diagnostics = [];
const chatDeliveries = [];
let socket;
const execute = promisify(execFile);

async function fingerprint(paths) {
  const entries = [];
  async function visit(path) {
    const items = await readdir(join(root,path), {withFileTypes:true});
    for (const item of items) {
      const child = path + "/" + item.name;
      if (item.isDirectory()) await visit(child);
      else if (item.isFile()) entries.push(child);
    }
  }
  for (const path of paths) {
    if (path.endsWith("/")) await visit(path.slice(0,-1));
    else entries.push(path);
  }
  const hash = createHash("sha256");
  for (const path of entries.sort()) {
    const digest = createHash("sha256").update(await readFile(join(root,path))).digest("hex");
    hash.update(path + "\0" + digest + "\n");
  }
  return hash.digest("hex");
}
async function until(read, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await wait(100);
  } while (Date.now() < deadline);
  throw Error("Timed out waiting for " + label);
}
async function openPort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function run(command, args, options = {}) {
  const child = spawn(command, args, { windowsHide: true, ...options });
  children.push(child);
  return child;
}
async function startLocalModel({model,alias,flags,existing}) {
  const server = process.env.LOOPP_LLAMA_SERVER || (process.platform === "win32" && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "Programs", "llama.cpp", "llama-server.exe") : "llama-server");
  if (existing) {
    const url = new URL(existing.url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
        url.username || url.password || url.pathname !== "/" || url.search || url.hash)
      throw Error("An existing model server must be a loopback origin.");
    const key = (await readFile(existing.keyFile, "utf8")).trim();
    const response = await fetch(url.origin + "/v1/models", {redirect:"error",headers:{Authorization:"Bearer " + key},signal:AbortSignal.timeout(5000)});
    assert.ok(response.ok && (await response.json()).data?.some(model => model.id === alias), "Shared local model is unavailable");
    return {url:url.origin,key};
  }
  await access(model).catch(() => { throw Error("Shared GGUF model not found: " + model); });
  const port = await openPort();
  const url = "http://127.0.0.1:" + port;
  const key = randomUUID() + randomUUID();
  const keyFile = join(directory, alias + "-api-key.txt");
  await writeFile(keyFile, key + "\n", {mode: 0o600});
  const child = run(server, ["-m", model, "--alias", alias, "--host", "127.0.0.1", "--port", String(port),
    "--parallel", "1", "--no-ui", "--api-key-file", keyFile, ...flags], {stdio:["ignore", "ignore", "pipe"]});
  let launchError, diagnostics = "";
  child.on("error", error => { launchError = error; });
  child.stderr.on("data", data => { diagnostics = (diagnostics + data).slice(-1200); });
  if (localQwen) child.stderr.on("data", data => rememberDiagnostic(data));
  await until(async () => {
    if (launchError) throw Error("Cannot launch llama-server. Set LOOPP_LLAMA_SERVER.", {cause: launchError});
    if (child.exitCode !== null) throw Error("llama-server exited. " + diagnostics);
    const response = await fetch(url + "/v1/models", {headers:{Authorization:"Bearer " + key}, signal:AbortSignal.timeout(1500)}).catch(() => null);
    return response?.ok && (await response.json()).data?.some(model => model.id === alias);
  }, alias, 90000);
  return {url, key};
}
function rememberDiagnostic(data) {
  diagnostics.push(String(data).slice(-1200));
  if (diagnostics.length > 12) diagnostics.shift();
}
async function runWorker() {
  await access(join(assets, "widget.js")).catch(() => { throw Error("Run npm run build before the offline browser check."); });
  console.log("Runtime source/fixture SHA-256:", await fingerprint(["src/","fixtures/dental/","prompts/dental/",
    "docs/dental/policies/","wrangler.jsonc","COMMIT_ALLOWLIST.json","package.json","package-lock.json","scripts/ingest-dental.mjs",
    "tests/dental-eval-worker.ts","tests/dental-eval-browser.mjs","tests/dental-eval-voice.mjs","tests/dental-eval-local-voice.mjs",
    "tests/helpers/dental-voice-fixture.ts","tests/helpers/local-dental-voice.ts","scripts/voice-lab-local.py"]));
  console.log("Built client SHA-256:", await fingerprint(["dist/client/"]));
  const selected = JSON.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"));
  const models = join(homedir(), "Documents", "Local Models");
  const qwen = localQwen ? await startLocalModel({
    model:process.env.LOOPP_QWEN_MODEL || join(models,"Qwen3.8-27B","Qwen3.8-27B-UD-Q2_K_XL.gguf"),
    alias:"qwen3.8-27b-local", flags:["--ctx-size","4096","--n-gpu-layers","999","--flash-attn","on"],
    existing: process.env.LOOPP_LOCAL_QWEN_URL ? {url:process.env.LOOPP_LOCAL_QWEN_URL,keyFile:process.env.LOOPP_LOCAL_QWEN_KEY_FILE} : undefined
  }) : undefined;
  const bge = localQwen ? await startLocalModel({
    model:process.env.LOOPP_BGE_MODEL || join(models,"bge-small-en-v1.5","bge-small-en-v1.5-f16.gguf"),
    alias:"bge-small-en-v1.5-local", flags:["--embedding","--pooling","cls","--ctx-size","512","--n-gpu-layers","0"],
    existing:process.env.LOOPP_LOCAL_BGE_URL ? {url:process.env.LOOPP_LOCAL_BGE_URL,keyFile:process.env.LOOPP_LOCAL_BGE_KEY_FILE} : undefined
  }) : undefined;
  const port = await openPort();
  const origin = "http://127.0.0.1:" + port;
  const workerConfig = {
    name: "offline-dental-browser", main: workerEntry, workers_dev: false, preview_urls: false,
    compatibility_date: selected.compatibility_date, compatibility_flags: selected.compatibility_flags,
    durable_objects: selected.durable_objects, migrations: selected.migrations,
    d1_databases: [{ binding: "POLICY_DB", database_name: "fixture", database_id: randomUUID(), remote: false }],
    assets: { ...selected.assets, directory: assets },
    vars: { AI_DAILY_NEURON_LIMIT: selected.vars.AI_DAILY_NEURON_LIMIT, SUPPORT_CONFIG: selected.vars.SUPPORT_CONFIG, DENTAL_BOOKING_ENABLED: "true",
      ...(process.argv.includes("--calendar") ? { DENTAL_CALENDAR_PREVIEW:"true" } : {}),
      ...(checkConcurrency || (serve && process.argv.includes("--concurrency-preview")) ? { DENTAL_CONCURRENCY_PREVIEW:"true" } : {}),
      ...(process.argv.includes("--voice") ? { PREVIEW_CALL_SECONDS:"300" } : {}),
      POLICY_ADMIN_ENABLED: "local-only", SUPPORT_DIAGNOSTICS: "operator", AI_BUDGET_ENFORCEMENT: "on",
      DENTAL_PREVIEW_CLOCK: systemClock ? "system" : "fixture",
      DEMO_RESET_CODE:fixtureOperatorCode, TEST_ACCESS_KEY: previewCode, SESSION_KEY_ID: "fixture", SESSION_SIGNING_KEY: randomUUID() + randomUUID(),
      ...(qwen && bge ? {LOCAL_QWEN_URL:qwen.url, LOCAL_QWEN_KEY:qwen.key, LOCAL_BGE_URL:bge.url, LOCAL_BGE_KEY:bge.key} : {}),
      ...(localSpeech ? {LOCAL_SPEECH_URL:localSpeech} : {}) }
  };
  const configPath = join(directory, "wrangler.json");
  await writeFile(configPath, JSON.stringify(workerConfig), { mode: 0o600 });
  const child = run(node, [join(root, "node_modules", "wrangler", "bin", "wrangler.js"), "dev", "--local",
    "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(await openPort()),
    "--config", configPath, "--persist-to", join(directory, "state")], {
    cwd: directory, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"]
  });
  let diagnostic = "";
  child.stderr.on("data", data => { diagnostic = (diagnostic + data).slice(-1000); });
  createInterface({input:child.stdout}).on("line", line => {
    const event = line.match(/loopp\.chat_delivery (\{.*\})/);
    if (event) {
      if (serve) console.info(event[0]);
      else chatDeliveries.push(JSON.parse(event[1]));
    }
    if (localQwen && /Local llama-server|Local Qwen transport/.test(line)) rememberDiagnostic(line);
  });
  if (localQwen) {
    child.stderr.on("data", data => {
      for (const line of String(data).split("\n")) if (/Local llama-server|Local Qwen transport/.test(line)) rememberDiagnostic(line);
    });
  }
  await until(async () => {
    if (child.exitCode !== null) throw Error("Offline Worker failed to start. " + diagnostic);
    return (await fetch(origin + "/api/session").catch(() => null))?.status === 401;
  }, "isolated Worker");
  const ingest = run(node, [join(root, "scripts", "ingest-dental.mjs"), origin], {
    cwd: root, env: { ...process.env, TEST_ACCESS_KEY: previewCode }, stdio: "inherit"
  });
  assert.equal(await new Promise(resolve => ingest.once("exit", resolve)), 0, "Local policy publication failed");
  return origin;
}
async function startBrowser(audioFile) {
  const candidates = [
    process.env.DENTAL_BROWSER_PATH,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/usr/bin/chromium", "/usr/bin/google-chrome"
  ].filter(Boolean);
  let binary;
  for (const path of candidates) if (await access(path).then(() => true, () => false)) { binary = path; break; }
  if (!binary) throw Error("Set DENTAL_BROWSER_PATH to an installed Chromium-based browser.");
  const profile = join(directory, "browser");
  await mkdir(profile);
  const audioFlags = audioFile ? ["--use-fake-device-for-media-stream","--use-fake-ui-for-media-stream",
    "--use-file-for-fake-audio-capture="+audioFile+"%noloop","--mute-audio"] : [];
  const child = run(binary, ["--headless=new", "--disable-gpu", "--disable-background-networking", "--disable-extensions",
    "--disable-component-update", "--no-first-run", "--remote-debugging-port=0", "--user-data-dir=" + profile, ...audioFlags, "about:blank"],
    { stdio: ["ignore","ignore","pipe"] });
  let diagnostic = "";
  child.stderr.on("data", data => { diagnostic = (diagnostic + data).slice(-1200); });
  const port = await until(async () => {
    // Edge on Windows may hand this profile to a new browser process and exit successfully.
    if (child.exitCode !== null && child.exitCode !== 0) throw Error("Headless browser exited (" + child.exitCode + "). " + diagnostic);
    try { return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0]; } catch {}
  }, "browser debugging port");
  const tabs = await (await fetch("http://127.0.0.1:" + port + "/json")).json();
  socket = new WebSocket(tabs.find(page => page.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve); socket.addEventListener("error", reject); });
  let next = 0;
  const pending = new Map();
  const wire = [];
  socket.addEventListener("message", msg => {
    const data = JSON.parse(msg.data);
    if (data.id) { pending.get(data.id)?.(data); pending.delete(data.id); }
    if (data.method === "Network.webSocketFrameReceived") {
      try { wire.push(JSON.parse(data.params.response.payloadData)); } catch {}
    }
  });
  function command(method, params = {}) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      pending.set(id, data => data.error ? reject(Error(data.error.message)) : resolve(data.result));
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function js(expression) {
    const value = await command("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (value.exceptionDetails) throw Error(value.exceptionDetails.exception.description);
    return value.result.value;
  }
  return { command, js, wire };
}
async function verifySavedEffect() {
  const query = "SELECT (SELECT count(*) FROM dental_appointments) AS appointments," +
    "(SELECT count(*) FROM dental_occupancy) AS cells," +
    "(SELECT count(*) FROM dental_operations WHERE status='succeeded') AS successes" +
    (localQwen ? ",(SELECT count(*) FROM fixture_vector_ids WHERE json_array_length(embedding)=384) AS indexed" : "");
  const result = await execute(node, [join(root,"node_modules","wrangler","bin","wrangler.js"),
    "d1","execute","fixture","--local","--persist-to",join(directory,"state"),"--config",join(directory,"wrangler.json"),
    "--command",query,"--json"], {cwd:directory,windowsHide:true,env:{...process.env,WRANGLER_SEND_METRICS:"false"}});
  const counts = JSON.parse(result.stdout)[0].results[0];
  const confirmed = weekdayVoiceCheck || checkClinicCalendar ? 0 :
    voiceBookingFiles ? 1 : browserSpeechFile ? 0 : localQwen && systemClock ? 2 : 1;
  assert.deepEqual(counts, {appointments:5+confirmed,cells:30+6*confirmed,successes:confirmed,...(localQwen ? {indexed:20} : {})});
  console.log("PASS: D1 contains exactly " + confirmed + " new appointments and " + confirmed + " successful operations, with six occupancy cells per appointment.");
}

async function verifyConcurrentConfirmations(origin) {
  function open(url,id,cookie) {
    const ws=new WireSocket(url.replace("http:","ws:")+"/agents/my-voice-agent/"+id,{headers:{Origin:url,Cookie:cookie}});
    const events=[];
    ws.on("message",(data,binary)=>{if(!binary)events.push(JSON.parse(data.toString()));});
    return {id,ws,events,send(message){ws.send(JSON.stringify(message));},reconnect(){return open(url,id,cookie);}};
  }
  async function connect(url) {
    const login=await fetch(url+"/api/login",{method:"POST",headers:{Origin:url},body:previewCode});
    assert.equal(login.status,200);
    const {id}=await login.json();
    return open(url,id,login.headers.getSetCookie()[0].split(";")[0]);
  }
  const alternate=new URL(origin);
  alternate.hostname="localhost";
  const clients=[];
  const message=text=>({type:"text_message",requestId:randomUUID(),text});
  const waitFor=(client,label,predicate)=>until(()=>client.events.find(predicate),label,15000);
  const response=(client,turn)=>waitFor(client,"saved reply",event=>event.type==="history" &&
    event.messages.some(item=>item.requestId===turn.requestId && item.role==="assistant"));
  const answer=(event,turn)=>event.messages.find(item=>item.requestId===turn.requestId&&item.role==="assistant").content;
  try {
    clients.push(await connect(origin),await connect(alternate.origin));
    assert.notEqual(clients[0].id,clients[1].id);
    await Promise.all(clients.map(async (client,index)=>{
      await waitFor(client,"authenticated room",event=>event.type==="history");
      const request=message("book Dec 1 10am");
      client.send(request);
      const offer=answer(await response(client,request),request);
      assert.match(offer,/10:00 AM to 11:00 AM.*Demo Chair C/);
      assert.ok(offer.includes(index===0?"Demo Member One":"Demo General One"));
    }));
    const confirmations=clients.map(()=>message("Yes, please book it."));
    // Queue both socket sends before awaiting either acknowledgement or result.
    clients.forEach((client,index)=>client.send(confirmations[index]));
    const replies=await Promise.all(clients.map(async (client,index)=>answer(await response(client,confirmations[index]),confirmations[index])));
    const winnerIndex=replies.findIndex(reply=>reply.includes("is booked"));
    assert.ok(winnerIndex>=0);
    assert.match(replies[1-winnerIndex],/opening is no longer available/);
    const reference=replies[winnerIndex].match(/appointment_[\w-]+/)?.[0];
    assert.ok(reference);
    const winner=clients[winnerIndex], original=confirmations[winnerIndex];
    await new Promise(resolve=>{winner.ws.once("close",resolve);winner.ws.close();});
    const reconnected=winner.reconnect();
    clients.push(reconnected);
    await waitFor(reconnected,"reconnected room",event=>event.type==="history");
    const replayStart=reconnected.events.length;
    reconnected.send(original);
    await waitFor(reconnected,"duplicate confirmation receipt",event=>event.type==="turn_ack"&&event.requestId===original.requestId&&event.duplicate);
    const history=await until(()=>reconnected.events.slice(replayStart).find(event=>event.type==="history"&&event.messages.some(item=>item.content.includes(reference))),"original reference on replay",15000);
    assert.equal(history.messages.filter(item=>item.role==="assistant"&&item.content.includes(reference)).length,1);
    console.log("PASS: independent patients dispatched together; one booking, one SLOT_UNAVAILABLE, exact request replay after reconnect returned the original reference.");
  } finally {
    for (const client of clients) client.ws.close();
  }
}

async function checkLocalVoiceBrowser(origin, audioFile) {
  const source = await readFile(audioFile);
  assert.equal(source.toString("ascii",36,40),"data");
  const silence = Buffer.alloc(3*32000);
  const padded = Buffer.concat([source.subarray(0,44),silence,source.subarray(44),Buffer.alloc(41600)]);
  padded.writeUInt32LE(padded.length-8,4);
  padded.writeUInt32LE(padded.length-44,40);
  const microphoneWav=join(directory,"browser-microphone.wav");
  await writeFile(microphoneWav,padded);
  const {command,js,wire}=await startBrowser(microphoneWav);
  await command("Network.enable");
  await command("Page.enable");
  await command("Emulation.setDeviceMetricsOverride", {width:1100,height:800,deviceScaleFactor:1,mobile:false});
  await command("Page.addScriptToEvaluateOnNewDocument",{source:`
    window.localVoicePlayback = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.buffer?.length) window.localVoicePlayback.push(this.buffer.length);
      return start.apply(this,args);
    };
  `});
  await command("Page.navigate",{url:origin+"/?support=open"});
  const element=selector=>"document.querySelector('loopp-support')?.shadowRoot?.querySelector("+JSON.stringify(selector)+")";
  const press=async selector=>{
    const {x,y}=await js("(() => { const r="+element(selector)+".getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
    const params={x,y,button:"left",clickCount:1};
    await command("Input.dispatchMouseEvent",{...params,type:"mousePressed"});
    await command("Input.dispatchMouseEvent",{...params,type:"mouseReleased"});
  };
  await until(()=>js(element("#access input")+" && !"+element("#access input")+".disabled"),"voice preview login");
  await js(element("#access input")+".focus()");
  await command("Input.insertText",{text:previewCode});
  await press("#access button");
  await until(()=>js(element("#call")+" && !"+element("#call")+".disabled"),"enabled local microphone");
  assert.match(await js(element("footer")+".innerText"),/Parakeet \+ Kokoro/);
  await press("#call");
  try {
    await until(()=>wire.find(e=>e.type==="turn_ack"&&e.source==="voice"),"browser voice turn accepted",30000);
  } catch (error) {
    const status=await js(element("#status")+"?.textContent");
    const notice=await js(element("#error")+"?.textContent");
    throw Error(error.message+"; widget="+JSON.stringify({status,notice})+"; wire="+JSON.stringify(
      wire.filter(e=>["voice_admission_rejected","error","status","voice_greeting","voice_greeting_unavailable"].includes(e.type)).slice(-12)));
  }
  const history=await until(()=>wire.find(e=>e.type==="history"&&e.messages.some(m=>m.role==="assistant"&&m.source==="voice")), "saved voice reply",45000);
  const transcript=history.messages.find(m=>m.role==="user"&&m.source==="voice")?.content;
  assert.match(transcript,/Phebe.*portrait/is);
  await until(()=>js("window.localVoicePlayback.length >= 2"),"decoded greeting and reply in the browser playback queue");
  assert.ok(!wire.some(e=>e.type==="tool_event"&&e.name==="confirm_booking"));
  assert.ok(!(await inspectFixtureTurns(js,wire))
    .flatMap(t=>t.calls??[]).some(c=>c.model.startsWith("@cf/")));
  await until(()=>js(element('button[aria-label="End call"]')+" !== null"),"active local call");
  await press('button[aria-label="End call"]');
  await until(()=>js(element('button[aria-label="Start voice call"]')+" !== null"),"stopped local call");
  console.log("PASS: Edge used the supplied English WAV as a virtual microphone, saved Parakeet's transcript, and decoded and queued Kokoro's locally generated reply.");
}
async function checkLoomBrowser(origin, files, hostedCode) {
  assert.ok(files && (hostedCode || localQwen && localSpeech), "The Loom rehearsal requires a configured voice route and three WAV files");
  const wav = Object.fromEntries(await Promise.all(["explain", "correction", "confirm"].map(async name=>
    [name,(await readFile(join(files,name+".wav"))).toString("base64")])));
  const {command,js,wire}=await startBrowser();
  await command("Network.enable");
  await command("Page.enable");
  await command("Page.addScriptToEvaluateOnNewDocument",{source:`
    let microphone, destination;
    navigator.mediaDevices.getUserMedia = async () => {
      microphone = new AudioContext();
      destination = microphone.createMediaStreamDestination();
      await microphone.resume();
      return destination.stream;
    };
    window.loomFeed = async (encoded) => {
      const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      const audio = microphone.createBufferSource();
      audio.buffer = await microphone.decodeAudioData(bytes.buffer);
      audio.connect(destination);
      audio.start();
    };
    window.loomPlayback = [];
    const start = AudioBufferSourceNode.prototype.start;
    const stop = AudioBufferSourceNode.prototype.stop;
    const playback = new WeakMap();
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.context !== microphone && this.buffer?.duration) {
        const delay = Math.max(0, (args[0] ?? 0) - this.context.currentTime) * 1000;
        const item = { duration: this.buffer.duration, scheduled: performance.now() + delay, ended: false, stoppedAt: null };
        this.addEventListener("ended", () => { item.ended = true; }, { once: true });
        playback.set(this,item);
        window.loomPlayback.push(item);
      }
      return start.apply(this,args);
    };
    AudioBufferSourceNode.prototype.stop = function (...args) {
      const item = playback.get(this);
      if (item) item.stoppedAt = performance.now();
      return stop.apply(this,args);
    };
  `});
  const element=selector=>"document.querySelector('loopp-support')?.shadowRoot?.querySelector("+JSON.stringify(selector)+")";
  async function click(selector) {
    const {x,y}=await js("(() => { const r="+element(selector)+".getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
    const params={x,y,button:"left",clickCount:1};
    await command("Input.dispatchMouseEvent",{...params,type:"mousePressed"});
    await command("Input.dispatchMouseEvent",{...params,type:"mouseReleased"});
  }
  async function input(selector,text) {
    await js(element(selector)+".focus()");
    await command("Input.insertText",{text});
  }
  async function finished(from,pattern,label,source="chat") {
    return until(()=>wire.slice(from).find(event=>event.type==="history"&&
      event.messages.at(-1)?.role==="assistant"&&event.messages.at(-1)?.source===source&&pattern.test(event.messages.at(-1).content)),label,50000);
  }
  async function chat(text,pattern,label) {
    const from=wire.length;
    await input("#text",text);
    await click("#send");
    return finished(from,pattern,label);
  }
  await command("Page.navigate",{url:origin+"/?support=open"});
  if (hostedCode) {
    await until(()=>js('document.querySelector("input[type=password]") !== null'),"hosted login gate");
    assert.equal(await js(`location.origin === ${JSON.stringify(origin)} && fetch("/api/login",{redirect:"error",method:"POST", body:${JSON.stringify(hostedCode)}}).then(r=>r.status)`),200,"hosted login");
    await command("Page.navigate",{url:origin+"/?calendar"});
    await until(()=>js("!!"+element(".support-launcher")),"booking launcher");
    await click(".support-launcher");
  } else {
    await until(()=>js(element("#access input")+" && !"+element("#access input")+".disabled"),"Loom login");
    await input("#access input",previewCode);
    await click("#access button");
  }
  await until(()=>js(element("#call")+" && !"+element("#call")+".disabled"),"Loom voice ready");
  const first=await chat("How far ahead can I book a cleaning with my membership? Can you also check December 1 at ten a.m.?",
    /30 calendar days.*L17-L21.*December 1.*10:00 AM.*Would you like me to book/is,"cited policy and morning offer");
  assert.ok(first.messages.at(-1).content.includes("No appointment is held"));
  console.log("PASS: combined chat request returned a cited 30-day rule and an unheld 10 AM offer.");
  await click("#call");
  await until(()=>js("window.loomPlayback.some(p=>performance.now()-p.scheduled>p.duration*1000)"),"spoken greeting finished",35000);
  const explanationStart=await js("window.loomPlayback.length");
  await js("window.loomFeed("+JSON.stringify(wav.explain)+")");
  await until(()=>js("window.loomPlayback.length>"+explanationStart),"audible explanation began",50000);
  const reviseStart=wire.length;
  const correctionPlayback=await js("window.loomPlayback.length");
  await js("window.loomFeed("+JSON.stringify(wav.correction)+")");
  const revised=await finished(reviseStart,/offer.*December 1.*2:00 PM.*Would you like me to book/is,"revised 2 PM voice offer","voice");
  await until(()=>js(`window.loomPlayback.slice(${explanationStart},${correctionPlayback}).some(p=>p.stoppedAt!==null&&p.stoppedAt-p.scheduled<p.duration*1000)`),"old audio stopped before it would have ended");
  await until(()=>wire.slice(wire.indexOf(revised)+1).some(event=>event.type==="status"&&event.status==="listening"),"server finished the revised offer");
  await until(()=>js(`(() => {
    const clips = window.loomPlayback;
    const interruption = clips.findLastIndex(p => p.stoppedAt !== null);
    const revisedClips = clips.slice(Math.max(${correctionPlayback}, interruption + 1));
    return revisedClips.length > 0 && revisedClips.every(p => p.ended);
  })()`),"revised audio finished",50000).catch(async error=>{
    console.error("Playback timing: "+JSON.stringify(await js("window.loomPlayback.slice("+explanationStart+")")));
    throw error;
  });
  assert.match(revised.messages.at(-2).content,/check (?:two|2)\s*p[.,]?\s*m\.? instead/i);
  assert.ok(!wire.some(event=>event.type==="tool_event"&&event.name==="confirm_booking"));
  console.log("PASS: Edge stopped the playing explanation during the spoken interruption, then played the new offer in the same conversation.");
  const confirmStart=wire.length;
  const receiptPlayback=await js("window.loomPlayback.length");
  await js("window.loomFeed("+JSON.stringify(wav.confirm)+")");
  const confirmation=await finished(confirmStart,/is booked.*December 1.*2:00 PM.*appointment_/is,"spoken booking confirmation","voice");
  const reference=confirmation.messages.at(-1).content.match(/appointment_[\w-]+/)?.[0];
  assert.ok(reference);
  await until(()=>js(`window.loomPlayback.length>${receiptPlayback}`),"spoken confirmation began",50000);
  await click('button[aria-label="End call"]');
  await command("Page.reload");
  await until(()=>js("!"+element("#call")+"?.disabled && !!"+element("#text")),"chat restored after reload");
  const saved=await chat("Which appointments do I have?",/booked|saved/i,"saved appointment lookup");
  assert.ok(saved.messages.at(-1).content.includes(reference)&&saved.messages.at(-1).content.includes("2:00 PM"));
  if (!hostedCode) {
    const sure=await chat("Are you sure?",/is booked.*2:00 PM/is,"reassurance readback");
    assert.ok(sure.messages.at(-1).content.includes(reference));
    await chat("Do you have any other openings?",/Available cleanings.*December 1/is,"other same-day openings");
  }
  const boundary=await chat("Can you guarantee that my membership covers whitening?",/reception|staff|outside|cannot|can't/i,"whitening boundary");
  const answer=boundary.messages.at(-1).content;
  assert.doesNotMatch(answer,/is booked|appointment_/i);
  const tools=wire.filter(event=>event.type==="tool_event"&&event.phase==="completed");
  for(const name of ["verify_patient_context","retrieve_policy","search_availability","prepare_booking","confirm_booking","get_my_appointments"])
    assert.ok(tools.some(event=>event.name===name),name);
  assert.equal(tools.filter(event=>event.name==="confirm_booking").length,1);
  const calls=(await inspectFixtureTurns(js,wire)).flatMap(turn=>turn.calls??[]);
  if (hostedCode) {
    assert.ok(calls.some(call=>call.model==="@cf/baai/bge-small-en-v1.5"&&call.status==="completed"&&!call.simulated));
    assert.ok(calls.some(call=>call.model==="@cf/deepseek-ai/deepseek-v4.1-flash-1017"&&call.status==="completed"&&!call.simulated));
  } else {
    assert.ok(calls.some(call=>call.model==="local:bge-small-en-v1.5"&&call.status==="completed"));
    assert.ok(calls.some(call=>call.model==="local:qwen3.8-27b"&&call.status==="completed"));
    assert.ok(!calls.some(call=>call.model.startsWith("@cf/")));
  }
  await click('button[aria-controls="conversation-panel"]');
  await until(()=>js(element("#conversation-panel")+"?.hasAttribute('open')"),"visible conversation activity");
  console.log("PASS: spoken booking and chat after reload returned the same time and reference.");
}

async function checkHostedReset(origin, accessCode, operatorCode) {
  const {command,js,wire}=await startBrowser();
  await command("Network.enable");
  await command("Page.enable");
  const ordinary=origin+"/?calendar&support=open";
  const read=path=>js(`fetch(${JSON.stringify(path)},{cache:"no-store"}).then(r=>r.json())`);
  const reset=code=>js(`fetch("/api/calendar-preview/reset",{method:"POST",body:${JSON.stringify(code)}}).then(r=>r.status)`);
  async function clickText(selector,text) {
    const target=`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e=>e.textContent.trim()===${JSON.stringify(text)})`;
    await until(()=>js(`!!(${target})`),text);
    await js(`(${target}).click()`);
  }
  await command("Page.navigate",{url:ordinary});
  await until(()=>js('document.querySelector("input[type=password]") !== null'),"hosted login gate");
  assert.equal(await reset("invalid"),403,"anonymous reset");
  assert.equal(await js(`location.origin === ${JSON.stringify(origin)} && fetch("/api/login",{redirect:"error",method:"POST",body:${JSON.stringify(accessCode)}}).then(r=>r.status)`),200);
  await command("Page.navigate",{url:ordinary});
  await until(()=>js('document.querySelector(".calendar-header,.upcoming-days") !== null'),"ordinary calendar");
  assert.equal(await js('document.querySelector(".calendar-reset")?.textContent.includes("operator only")'),true,"calendar labels the operator-only action");
  const before=await read("/api/calendar-preview");
  if (process.argv.includes("--verify-after-reset")) {
    assert.deepEqual(before.bookings,[]);
    const available=(date,time)=>Object.values(before.days[date][time]).filter(x=>x==="available").length;
    assert.equal(available("2026-12-01","09:00"),0);
    assert.equal(available("2026-12-01","10:00"),1);
    assert.equal(available("2026-12-02","14:00"),3);
    assert.equal(available("2026-12-09","10:00"),3);
    await until(()=>wire.find(e=>e.type==="history"&&e.messages.length===0),"empty hosted conversation");
    assert.ok(!wire.some(e=>e.type==="observability"));
    console.log("PASS: hosted slots restored, demo booking list and fresh conversation empty, zero AI calls.");
    return;
  }
  assert.deepEqual(before.bookings.map(b=>b.start.slice(0,16)),["2026-12-01T14:00","2026-12-02T14:00","2026-12-09T10:00","2026-12-09T14:00"]);
  const sessionBefore=await read("/api/session");
  assert.ok(sessionBefore.id);
  assert.equal(await reset("invalid"),403,"ordinary login is insufficient to reset");
  await clickText("button.calendar-reset","Remove demo bookings (operator only)…");
  assert.equal(await js('!!document.querySelector(".reset-prompt input[type=password]")'),true);
  await clickText(".reset-prompt button","Keep bookings");
  assert.equal((await read("/api/calendar-preview")).bookings.length,4,"cancel is read-only");
  await clickText("button.calendar-reset","Remove demo bookings (operator only)…");
  await js(`(() => {
    if (location.origin !== ${JSON.stringify(origin)}) throw Error("Unexpected test origin");
    const input = document.querySelector(".reset-prompt input[type=password]");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,${JSON.stringify(operatorCode)});
    input.dispatchEvent(new Event("input",{bubbles:true}));
  })()`);
  await until(()=>js('document.querySelector(".reset-confirm")?.disabled===false'),"operator confirmation enabled");
  const from=wire.length;
  await clickText("button.reset-confirm","Confirm demo reset");
  await until(async()=>{const current=await read("/api/session");return current.id && current.id!==sessionBefore.id;},"fresh hosted session after reset");
  const history=await until(()=>wire.slice(from).find(e=>e.type==="history"&&e.messages.length===0),"empty conversation history after reset");
  assert.equal(history.messages.length,0);
  const after=await read("/api/calendar-preview");
  assert.deepEqual(after.bookings,[]);
  assert.equal(Object.values(after.days["2026-12-01"]["09:00"]).filter(x=>x==="available").length,0);
  assert.equal(Object.values(after.days["2026-12-01"]["10:00"]).filter(x=>x==="available").length,1);
  for (const booking of before.bookings) {
    const [date,time]=booking.start.slice(0,16).split("T");
    assert.equal(after.days[date][time][booking.pair],"available");
  }
  assert.ok(!wire.some(e=>e.type==="observability"&&(e.snapshot?.turns?.length||e.snapshot?.speechCalls?.length)));
  console.log("PASS: ordinary and unauthenticated reset denied; cancel preserved four bookings; authorized reset reopened their slots, preserved seed occupancy, and started an empty conversation with no AI calls.");
}

// Fetch only the explicitly selected fixture turns with a room-bound operator grant.
async function inspectFixtureTurns(js, wire) {
  assert.ok(!wire.some(e=>e.type==="observability"),"No automatic measurement broadcast");
  const ids=wire.findLast(e=>e.type==="history")?.turns.map(t=>t.requestId)??[];
  return js("("+readSelected.toString()+")("+JSON.stringify(ids)+")");
}
async function readSelected(ids) {
  const {id}=await (await fetch("/api/session")).json();
  const sock=new WebSocket(location.origin.replace(/^http/,"ws")+"/agents/my-voice-agent/"+id);
  try {
    await new Promise((resolve,reject)=>{sock.onopen=resolve;sock.onerror=reject;});
    const records=[];
    for(const requestId of ids) {
      const nonce=crypto.randomUUID();
      const record=await new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(Error("Missing selected-turn response")),5000);
        sock.onmessage=e=>{if(typeof e.data!=="string")return;const v=JSON.parse(e.data);if(v.nonce===nonce){clearTimeout(timeout);resolve(v.turn);}};
        sock.send(JSON.stringify({type:"operator_turn",nonce,requestId}));
      });
      if(record)records.push(record);
    }
    return records;
  } finally {sock.close();}
}
async function checkBrowser(origin) {
  const { command, js, wire } = await startBrowser();
  await command("Network.enable");
  await command("Page.enable");
  await command("Emulation.setDeviceMetricsOverride", { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
  await command("Page.navigate", { url: origin + "/?support=open" });
  const shadow = "document.querySelector('loopp-support')?.shadowRoot";
  const element = selector => shadow + "?.querySelector(" + JSON.stringify(selector) + ")";
  const click = selector => js(element(selector) + ".click()");
  async function openActivity() {
    await click('button[aria-controls="conversation-panel"]');
    await until(()=>js("!!"+element(".activity-overview")),"conversation activity opens directly");
    assert.equal(await js("!!"+element(".operator-access input")),false);
  }


  async function type(selector, text) {
    await js(element(selector) + ".focus()");
    await command("Input.insertText", { text });
  }
  async function login() {
    await until(() => js(element("#access input") + " && !" + element("#access input") + ".disabled"), "login form");
    await type("#access input", previewCode);
    await click("#access button");
    await until(() => js(element(".starter-question") + " && !" + element(".starter-question") + ".disabled"), "connected widget");
  }
  await login();
  assert.match(await js('document.querySelector("main").innerText'), /cleaning/i);
  assert.match(await js(element(".starter-question") + ".innerText"), /cleaning/i);
  const modeLabel = localQwen ? "Local Qwen · Local BGE semantic search" : "Scripted preview";
  await until(() => js(element("footer") + ".innerText.includes(" + JSON.stringify(modeLabel) + ")"), "visible preview mode label");
  assert.match(await js(element("#empty") + ".innerText"), /Contact reception for treatment, insurance, payments/i);
  async function turn(text, pattern, expectedCount, submit = "programmatic") {
    if (submit === "option" || submit === "confirm") {
      const selector = submit === "option" ? ".booking-option" : ".booking-confirm";
      await until(() => js(element(selector) + " && !" + element(selector) + ".disabled"), "booking button ready");
      await click(selector);
    } else if (submit === "enter") {
      assert.equal(await js(shadow + "?.activeElement?.id"), "text", "Follow-up typing must work without another click");
      await command("Input.insertText", { text });
      assert.equal(await js(element("#text") + ".value"), text, "Typing without a click must enter the follow-up");
      await until(() => js("!" + element("#send") + ".disabled"), "follow-up ready to send");
      const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
      await command("Input.dispatchKeyEvent", { ...enter, type: "rawKeyDown" });
      await command("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
    } else {
      await type("#text", text);
      if (submit === "pointer") {
        const { x, y } = await js("(() => { const box = " + element("#send") +
          ".getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()");
        const pointer = { x, y, button: "left", clickCount: 1 };
        await command("Input.dispatchMouseEvent", { ...pointer, type: "mousePressed" });
        await command("Input.dispatchMouseEvent", { ...pointer, type: "mouseReleased" });
      } else {
        await click("#send");
      }
    }
    if (submit !== "programmatic") {
      assert.equal(await js(shadow + "?.activeElement?.id"), "text", "Composer must retain focus immediately after " + submit);
    }
    const response = await until(async () => {
      const messages = await js("Array.from(" + shadow + '.querySelectorAll(".message.assistant[data-request-id]"), m => m.innerText)');
      return messages.length >= expectedCount && messages.at(-1);
    }, "saved assistant turn " + expectedCount, 30000);
    if (localQwen && !pattern.test(response)) {
      const observation = (await inspectFixtureTurns(js,wire)).at(-1);
      if (observation) console.error("Local turn status:", JSON.stringify({status:observation.status, failure:observation.failure,
        calls:observation.calls?.map(({model, status, failure, elapsedMs}) => ({model, status, failure, elapsedMs})),
        tools:observation.tools?.map(({name,phase})=>({name,phase}))}));
    }
    assert.match(response, pattern);
    if (submit !== "programmatic") {
      assert.equal(await js(shadow + "?.activeElement?.id"), "text", "Reply must not steal composer focus after " + submit);
    }
    return response;
  }
  if (longConversation) {
    for (let batch=0;batch<2;batch++) {
      for (let n=0;n<4;n++)
        await turn("How far ahead can I book a cleaning?", /30 calendar days/i, batch*4+n+1);
      console.log("PASS: accepted " + (batch+1)*4 + " turns in one conversation; waiting for the rate window.");
      // Allow the real per-minute guard to reset, without reloading or creating a new room.
      await wait(60_050);
    }
    await turn("Can I book a routine cleaning on December 1 at 2 pm?", /Would you like me to book it/i, 9);
    const confirmation = await turn("Yes, book that appointment.", /is booked/i, 10);
    const reference = confirmation.match(/appointment_[\w-]+/)?.[0];
    assert.ok(reference);
    await command("Page.reload");
    await until(async () => (await js(element("#messages") + '?.innerText ?? ""')).includes(reference), "same booking after long-conversation reload");
    const readback = await turn("Which appointments do I have?", /booked|saved/i, 11);
    assert.ok(readback.includes(reference) && readback.includes("2:00 PM"));
    assert.equal(wire.filter(event=>event.type==="turn_ack" && !event.duplicate).length,11);
    console.log("PASS: ninth turn accepted, tenth confirmed exactly one booking, and eleventh read it back after a reload in the same conversation.");
    return;
  }
  const today = systemClock ? new Intl.DateTimeFormat("en-CA", {
    timeZone:"America/New_York", year:"numeric", month:"2-digit", day:"2-digit"
  }).format(new Date()) : "2026-11-30";
  const nextMonday = new Date(today + "T12:00:00Z");
  do nextMonday.setUTCDate(nextMonday.getUTCDate() + 1); while (nextMonday.getUTCDay() !== 1);
  const mondayLabel = new Intl.DateTimeFormat("en-US", {
    timeZone:"UTC", weekday:"long", month:"long", day:"numeric"
  }).format(nextMonday);
  const nextFridayAfter = new Date(+nextMonday + 11 * 86400000).toISOString().slice(0,10);
  const withRelativeDate = localQwen && systemClock;
  if (checkClinicCalendar) {
    assert.equal(today, "2026-11-26", "This reproducer uses the incident's clinic-local Thursday.");
    const closed = await turn("I want cleaning the day after tormorrow", /clinic is closed on Saturday, November 28.*next clinic day is Monday, November 30/i, 1);
    assert.ok(!closed.includes("There is no opening for that request"));
    assert.ok(!wire.some(event=>event.type==="tool_event" && ["search_availability","prepare_booking","confirm_booking"].includes(event.name)));
    const monday = await turn("10 AM", /Monday, November 30, 2026, 10:00 AM to 11:00 AM.*Would you like me to book it/is, 2);
    assert.match(monday,/No appointment is held/);
    assert.ok(!wire.some(event=>event.type==="tool_event" && event.name==="confirm_booking"));
    console.log("PASS: the exact typo resolved to Saturday closure; 10 AM searched on suggested Monday without booking.");
    return;
  }
  let offer;
  let offerTurn = 1;
  if (withRelativeDate) {
    const firstTurn = wire.length;
    const question = await turn("I want cleaning on next Monday.", /Do you mean Monday.*What time or time range/i, 1, "pointer");
    assert.ok(question.includes(mondayLabel));
    assert.ok(!wire.slice(firstTurn).some(event=>event.type==="tool_event" && ["search_availability","prepare_booking","confirm_booking"].includes(event.name)));
    offer = await turn("10 AM", /Would you like me to book it/i, 2, "enter");
    offerTurn = 2;
    assert.ok(offer.includes(mondayLabel));
    assert.match(offer, /10:00 AM/);
  } else if (localQwen) {
    offer = await turn("Can I book a routine cleaning on December 1 at 2 pm?", /shall I book|like me to book/i, 1, "pointer");
    assert.match(offer, /2:00|14:00|2 PM/i);
  } else {
    await turn("Can you find a routine cleaning next week?", /Available cleanings.*December 7/is, 1, "pointer");
    offer = await turn("Option 1", /December 7.*9:00 AM.*Would you like me to book it/is, 2, "option");
    offerTurn = 2;
    assert.ok(await js("!" + element(".booking-option")), "Older choices must no longer be actionable");
    assert.ok(!wire.some(event=>event.type==="tool_event"&&event.name==="confirm_booking"));
  }
  const confirmation = await turn(localQwen ? "Yes, book that appointment." : "Yes, please book it.",
    /is booked|confirmed|saved/i, offerTurn + 1, localQwen ? "enter" : "confirm");
  assert.equal(await js("!!" + element('.composer-area [data-delivery="accepted"]')), false);
  await openActivity();
  await click(".measurement-drill > summary");
  await until(() => js(element('.delivery-details[data-delivery="accepted"]')+"?.dataset.requestId"), "selected turn delivery");
  const deliveryId = await js(element('.delivery-details[data-delivery="accepted"]') + "?.dataset.requestId");
  assert.ok(deliveryId, "Activity must show the server's acceptance and request ID");
  assert.match(await js(element(".delivery-details") + ".innerText"), /Received by the server.*Message request ID/s);
  assert.ok(wire.some(event => event.type === "turn_ack" && event.requestId === deliveryId));
  await until(() => chatDeliveries.find(event => event.requestId === deliveryId && event.outcome === "accepted"), "matching server delivery log");
  await click('button[aria-label="Close activity"]');
  assert.equal(await js(element("#text") + ".value"), "", "Clear the draft after server acceptance");
  const reference = confirmation.match(/appointment_[\w-]+/)?.[0];
  assert.ok(reference, "Confirmed response must include saved synthetic appointment reference");
  if (withRelativeDate) {
    await command("Page.reload");
    await until(async () => (await js(element("#messages") + '?.innerText ?? ""')).includes(reference), "restored Monday appointment before readback");
  }
  const readback = await turn("Which appointments do I have?", /booked|saved/i, offerTurn + 2);
  assert.ok(readback.includes(reference), "Readback must report the same appointment");
  if (withRelativeDate) {
    assert.ok(readback.includes(mondayLabel) && readback.includes("10:00 AM"));
    console.log("PASS: real local Monday date and time question, exact 10 AM offer, one confirmation, and same date, time and reference after reload.");
  }
  const tools = wire.filter(event => event.type === "tool_event");
  const completed = tools.filter(event => event.phase === "completed");
  const names = new Set(completed.map(event => event.name));
  for (const name of ["verify_patient_context", "retrieve_policy", "search_availability", "prepare_booking",
    "confirm_booking", "get_operation_status", "get_my_appointments"]) assert.ok(names.has(name), name);
  for (const event of completed) assert.ok(tools.some(other => other.invocationId === event.invocationId && other.phase === "start"));
  const deltas = wire.filter(event => event.type === "transcript_delta");
  assert.ok(deltas.length > 1, "Expected streamed protocol content");
  await command("Page.reload");
  await until(async () => (await js(element("#messages") + '?.innerText ?? ""')).includes(reference), "restored saved history");
  await openActivity();
  await until(() => js(element("#conversation-panel") + '?.hasAttribute("open")'), "observation drawer");
  await click(".measurement-drill > summary");
  await until(() => js(element('.delivery-details[data-delivery="accepted"]')+"?.dataset.requestId"), "restored turn delivery");
  const restoredDeliveryId = await js(element('.delivery-details[data-delivery="accepted"]') + "?.dataset.requestId");
  assert.ok(restoredDeliveryId && wire.some(event => event.type === "turn_ack" && event.requestId === restoredDeliveryId),
    "The activity panel must restore the accepted chat request ID from history");
  await click('button[aria-label="Close activity"]');
  console.log("PASS: browser login, " + deltas.length + " text deltas, " + names.size + " distinct completed tools, same saved appointment after readback and reload, activity drawer.");
  if (localQwen) {
    await command("Network.clearBrowserCookies");
    await command("Page.reload");
    await login();
    const baseline = wire.length;
    const date = await turn("Friday the week after next at 7:30", new RegExp("(?:AM or PM).*" + nextFridayAfter, "i"), 1);
    const time = await turn("What about after work next Friday?", /what time or time range|which calendar date/i, 2);
    const insurance = await turn("Will my dental insurance pay for this cleaning?", /can't check insurance.*contact reception/i, 3);
    const change = await turn("Can you move the cleaning I already booked to another day?", /can't change or cancel.*contact reception/i, 4);
    assert.ok(!wire.slice(baseline).some(event => event.type==="tool_event" &&
      ["search_availability","prepare_booking","confirm_booking"].includes(event.name)));
    const calls = (await inspectFixtureTurns(js,wire))
      .flatMap(turn => turn.calls ?? []);
    assert.ok(calls.some(call => call.model === "local:qwen3.8-27b" && call.status === "completed"), "Expected real local Qwen in the observation log.");
    assert.ok(calls.some(call => call.model === "local:bge-small-en-v1.5" && call.status === "completed"), "Expected real local BGE in the observation log.");
    assert.ok(!calls.some(call => call.model.startsWith("@cf/")), "Cloudflare inference must be absent in local mode.");
    console.log("Local Qwen actual responses:", JSON.stringify({offer,confirmation,date,time,insurance,change}));
    if (withRelativeDate) {
      await command("Network.clearBrowserCookies");
      await command("Page.reload");
      await login();
      const requested = await turn("I'd like a cleaning on next Monday.", /Do you mean Monday.*What time or time range/i, 1);
      assert.ok(requested.includes(mondayLabel));
      const ambiguous = await turn("10", /Did you mean AM or PM/i, 2);
      assert.ok(ambiguous.includes(nextMonday.toISOString().slice(0,10)));
      await turn("7 AM", /outside the clinic's opening hours/i, 3);
      const corrected = await turn("9:30 AM", /requested time is unavailable.*other openings on the same date/is, 4);
      assert.ok(corrected.includes(mondayLabel) && corrected.includes("9:00 AM") && corrected.includes("11:00 AM"));
      console.log("PASS: real local alternate wording, bare hour clarification, opening-hours rejection, and same-day alternatives when the corrected time overlaps the booking.");

      const dayLabel = new Intl.DateTimeFormat("en-US", {timeZone:"UTC",weekday:"long",month:"long",day:"numeric"});
      const nextTuesdayLabel = dayLabel.format(new Date(+nextMonday + 86400000));
      const followingMondayLabel = dayLabel.format(new Date(+nextMonday + 7 * 86400000));
      const followingTuesdayLabel = dayLabel.format(new Date(+nextMonday + 8 * 86400000));
      await command("Network.clearBrowserCookies");
      await command("Page.reload");
      await login();
      const compareStart = wire.length;
      const undecided = await turn("Hmm, maybe Monday or Tuesday.", /Which day and time works better/i, 1);
      assert.ok(undecided.includes(mondayLabel) && undecided.includes(nextTuesdayLabel));
      const later = await turn("Actually, maybe the week after next.", /Which day and time works better/i, 2);
      assert.ok(later.includes(followingMondayLabel) && later.includes(followingTuesdayLabel));
      assert.ok(!wire.slice(compareStart).some(e=>e.type==="tool_event" && e.name==="search_availability"));
      const both = await turn("Show me both.", /Available cleanings.*Nothing has been held/is, 3);
      assert.ok(both.includes(followingMondayLabel) && both.includes(followingTuesdayLabel));
      await turn("Maybe this one.", /I haven't booked anything/i, 4);
      assert.ok(!wire.slice(compareStart).some(e=>e.type==="tool_event" && ["prepare_booking","confirm_booking"].includes(e.name)));

      await command("Network.clearBrowserCookies");
      await command("Page.reload");
      await login();
      const selectStart = wire.length;
      const sameMessage = await turn("月曜日か火曜日、でも再来週かな。", /Which day and time works better/i, 1);
      assert.ok(sameMessage.includes(followingMondayLabel) && sameMessage.includes(followingTuesdayLabel));
      const selected = await turn("Tuesday sounds better.", /What time or time range works for you on Tuesday/i, 2);
      assert.ok(selected.includes(followingTuesdayLabel));
      const offerTuesday = await turn("10 AM", /Would you like me to book it/i, 3);
      assert.ok(offerTuesday.includes(followingTuesdayLabel) && offerTuesday.includes("10:00 AM"));
      await turn("Hmm, I might go with this one.", /I haven't booked anything/i, 4);
      assert.ok(!wire.slice(selectStart).some(e=>e.type==="tool_event" && e.name==="confirm_booking"));
      console.log("PASS: real local weekday hesitation, two-turn and same-message week changes, exact comparison of both days, Tuesday time follow-up, and no tentative booking.");

      await command("Network.clearBrowserCookies");
      await command("Page.reload");
      await login();
      const revised = await turn("Monday or Tuesday, but maybe the week after next.", /Which day and time works better/i, 1);
      assert.ok(revised.includes(followingMondayLabel) && revised.includes(followingTuesdayLabel));
      const revisedOffer = await turn("Tuesday at 10 AM.", /Would you like me to book it/i, 2);
      assert.ok(revisedOffer.includes(followingTuesdayLabel) && revisedOffer.includes("10:00 AM"));
      const revisedConfirmation = await turn("Yes, book that appointment.", /is booked|confirmed|saved/i, 3);
      const revisedReference = revisedConfirmation.match(/appointment_[\w-]+/)?.[0];
      assert.ok(revisedReference && revisedConfirmation.includes(followingTuesdayLabel));
      await command("Page.reload");
      await until(async () => (await js(element("#messages") + '?.innerText ?? ""')).includes(revisedReference), "restored revised appointment after reload");
      const revisedReadback = await turn("Which appointments do I have?", /booked|saved/i, 4);
      assert.ok(revisedReadback.includes(revisedReference) && revisedReadback.includes(followingTuesdayLabel) && revisedReadback.includes("10:00 AM"));
      console.log("PASS: real local booking after a week correction and exact Tuesday choice; same reference and time after reload.");

      await command("Network.clearBrowserCookies");
      await command("Page.reload");
      await login();
      const displayed = await turn("Check availability for a cleaning on next Monday.", /Available cleanings.*ask me to check another time/is, 1);
      assert.ok(displayed.includes(mondayLabel));
      assert.doesNotMatch(displayed, /2:00 PM to/, "2 PM may be an end time, but must not be one of the displayed starts");
      const unlistedOffer = await turn("How about 2 PM instead?", /Would you like me to book it/i, 2);
      assert.ok(unlistedOffer.includes(mondayLabel));
      assert.match(unlistedOffer, /2:00 PM to/);
      console.log("PASS: real local search offers an unlisted free start time on the displayed date.");
    }
    await command("Network.clearBrowserCookies");
    await command("Page.reload");
    await login();
    const policyQuestions = [
      "How far ahead can I book a cleaning?",
      "If I'm planning ahead, what's the furthest out I can put a routine cleaning on the calendar?",
      "Can I schedule my routine cleaning more than a month in advance?"
    ];
    for (const [i, text] of policyQuestions.entries()) {
      const answer = await turn(text, /30 calendar days.*Care-member scheduling plan v1\.0\.0/s, i + 1);
      const source = await js("Array.from(" + shadow + '.querySelectorAll(".message.assistant[data-request-id]")).at(-1)?.querySelector("a")?.getAttribute("href")');
      assert.match(source, /\/api\/policy-sources\/POL-MEMBERSHIP-CARE-001\/1\.0\.0#L17-L21$/);
      const retrieval = (await inspectFixtureTurns(js,wire)).at(-1);
      assert.ok(retrieval?.calls.some(call => call.model === "local:bge-small-en-v1.5" && call.status === "completed"));
      assert.ok(retrieval?.calls.some(call => call.model === "local:qwen3.8-27b" && call.status === "completed"));
      console.log("Local semantic retrieval:", JSON.stringify({text,answer,source}));
    }
    return;
  }
  // A new authenticated room has its own rate counter and conversation, with the same server-bound demo patient.
  await command("Network.clearBrowserCookies");
  await command("Page.reload");
  await login();
  const beforeFaults = wire.length;
  await turn("Fixture: inject one planner timeout.", /time|timed out/i, 1);
  await turn("Fixture: inject one upstream 429.", /limiting requests|rate limit/i, 2);
  await turn("Fixture: fail the booking-policy tool.", /did not finish|unavailable|try again/i, 3);
  const recovered = await turn("Which appointments do I have?", /cleaning|saved/i, 4);
  assert.ok(recovered.includes(reference));
  for(let count=5;count<=10;count++) {
    await turn("Which appointments do I have?", /cleaning|saved/i, count);
  }
  const rejectedDraft = "Is my appointment saved?";
  await type("#text", rejectedDraft);
  await click("#send");
  await until(() => wire.slice(beforeFaults).some(e=>e.type==="turn_rejected"&&e.code==="rate_limited"), "local admission limit");
  const rejectedNotice = element('.composer-area [data-delivery="rejected"]');
  await until(() => js(rejectedNotice + "?.dataset.requestId"), "visible server rejection");
  assert.match(await js(rejectedNotice + ".innerText"), /10 new requests per minute.*draft is restored/i);
  assert.equal(await js(element("#text") + ".value"), rejectedDraft);
  const rejectedId = await js(rejectedNotice + ".dataset.requestId");
  await until(() => chatDeliveries.find(event => event.requestId === rejectedId && event.outcome === "rejected" && event.detail === "rate_limited"), "matching rejection log");
  console.log("PASS: browser acceptance and rejection match server log IDs; rejected input stays in the composer.");
  const faultEvents = wire.slice(beforeFaults).filter(e=>e.type==="tool_event");
  assert.ok(faultEvents.some(e=>e.name==="retrieve_policy"&&e.phase==="failed"));
  assert.ok(faultEvents.every(e=>e.name!=="confirm_booking"));
  console.log("PASS: injected planner timeout, upstream 429 and mid-chain tool failure; original receipt recovered, eleventh request rate-limited, no extra booking call.");
  await command("Network.clearBrowserCookies");
  await command("Page.reload");
  await login();
  await turn("What time is available?", /which calendar date/i, 1);
  await turn("I want to look up booking window", /scheduling window runs from/i, 2);
  await openActivity();
  await click(".measurement-drill > summary");
  await until(() => js(element("#conversation-panel") + '?.innerText.includes("Supported by current policy")'), "visible policy verdict");
  await click('button[aria-label="Close activity"]');
  await turn("I want 1 pm on next wendesday", /which calendar date/i, 3);
  const alternateReadback = await turn("saved appointment", /saved cleanings/i, 4);
  assert.ok(alternateReadback.includes(reference), "Alternate wording must read back the same appointment");
  console.log("PASS: alternate wording reaches date clarification, booking policy and saved appointment readback.");
  await command("Network.clearBrowserCookies");
  await command("Page.reload");
  await login();
  const beforeBoundary = wire.length;
  await turn("Can you cancel my cleaning?", /can't change or cancel.*contact reception.*no appointment was created or changed/i, 1);
  await turn("Do you take dental insurance?", /can't check insurance.*contact reception/i, 2);
  assert.ok(!wire.slice(beforeBoundary).some(event => event.type === "tool_event" && event.name === "confirm_booking"));
  console.log("PASS: scope is visible; cancellation and insurance requests receive specific reception guidance without a booking action.");
  await command("Network.clearBrowserCookies");
  await command("Page.reload");
  await login();
  await turn("Can you find me a routine cleaning next week?", /Available cleanings.*ask me to check another time/is, 1);
  const structured = element(".message.assistant .dental-reply");
  assert.ok(await js(structured + '?.querySelectorAll("ol > li > strong").length') >= 2,
    "Each numbered time needs its own semantic row with a highlighted date and time");
  const citationLink = ".message.assistant .dental-reply .source-link";
  assert.match(await js(element(citationLink) + '.getAttribute("href")'), /\/api\/policy-sources\/POL-MEMBERSHIP-CARE-001\/1\.0\.0#L17-L21$/);
  await click(citationLink);
  await until(() => js(element("#conversation-panel") + '?.hasAttribute("open")'), "readable policy evidence");
  assert.ok(await js(element('#conversation-panel .source-record blockquote') + '?.textContent.trim().length>0'));
  await click('button[aria-label="Close activity"]');
  await command("Emulation.setDeviceMetricsOverride", {width:390,height:800,deviceScaleFactor:1,mobile:false});
  assert.ok(await js(structured + '?.scrollWidth <= ' + structured + '?.clientWidth'), "No horizontal overflow on a narrow screen");
  console.log("PASS: scannable booking options, accessible numbered rows and citation navigation fit a narrow screen.");
}
try {
  const origin = hostedLoom || hostedReset ? process.env.LOOPP_HOSTED_ORIGIN : await runWorker();
  if (hostedLoom || hostedReset) {
    const allowed = process.env.LOOPP_AUTHORIZED_TEST_ORIGIN;
    if (!allowed || origin !== allowed || new URL(allowed).protocol !== "https:" || new URL(allowed).origin !== allowed)
      throw new Error("Set the exact authorized HTTPS test origin before running a hosted check.");
    const TEST_ACCESS_KEY = process.env.TEST_ACCESS_KEY;
    assert.ok(TEST_ACCESS_KEY,"Missing hosted preview access code");
    if (hostedReset) {
      const operatorCode=process.env.DEMO_RESET_CODE ?? "";
      assert.match(operatorCode,/^[a-f0-9]{48}$/);
      await checkHostedReset(origin,TEST_ACCESS_KEY,operatorCode);
    } else await checkLoomBrowser(origin,voiceBookingFiles,TEST_ACCESS_KEY);
  } else if (serve) {
    console.log((localQwen ? "Local Qwen with a local BGE semantic policy index. " : "Offline fixture with synthetic model and index. ") +
      "Use " + origin + (process.argv.includes("--calendar") ? "/?calendar&support=open" : "/?support=open") + " and code " + previewCode + ".");
    console.log('Use these chat turns: "Can I book a routine cleaning on December 1 at 2 pm?", "Yes, book that appointment.", "Which appointments do I have?"');
    console.log("Press Ctrl+C to close this isolated preview." +
      (localSpeech ? " Local Parakeet and Kokoro voice is enabled." : ""));
    await new Promise(done => { process.once("SIGINT", done); process.once("SIGTERM", done); });
  } else if (process.argv.includes("--check-loom")) {
    await checkLoomBrowser(origin,voiceBookingFiles);
    await verifySavedEffect();
  } else if (checkConcurrency) {
    await verifyConcurrentConfirmations(origin);
    await verifySavedEffect();
  } else if (process.argv.includes("--voice")) {
    await checkDentalVoice(origin, previewCode);
  } else if (browserSpeechFile || voiceBookingFiles) {
    if (browserSpeechFile) await checkLocalVoiceBrowser(origin,browserSpeechFile);
    if (voiceBookingFiles) await checkLocalVoiceBooking(origin,previewCode,voiceBookingFiles,weekdayVoiceCheck);
    await verifySavedEffect();
  } else {
    await checkBrowser(origin);
    await verifySavedEffect();
  }
} catch (error) {
  if (localQwen) console.error(diagnostics.join("\n"));
  throw error;
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    const closed = new Promise(resolve => socket.addEventListener("close", resolve, {once:true}));
    socket.send(JSON.stringify({id:1000000,method:"Browser.close"}));
    await Promise.race([closed,wait(1500)]);
    socket.close();
  }
  for (const child of children.reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = new Promise(resolve => child.once("close", resolve));
    if (process.platform === "win32" && child.pid) {
      const stop = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      await new Promise(resolve => stop.once("close", resolve));
    } else child.kill();
    await Promise.race([closed, wait(1500)]);
  }
  const temporaryRoot = await realpath(tmpdir());
  const owned = await realpath(directory);
  if (dirname(owned) === temporaryRoot && basename(owned).startsWith("loopp-dental-browser-")) {
    await rm(owned, { recursive: true, force: true, maxRetries: 3 }).catch(() => console.warn("Some temporary fixture files remain at " + resolve(owned)));
  }
}

