// Development-only synthetic input and playback instrumentation.
const emit = (value: object) => fetch("/__test/evidence", { method: "POST", body: JSON.stringify(value) }).catch(() => {});
const supportElement = (id: string) => document.querySelector("loopp-support")?.shadowRoot?.getElementById(id);
const NativeSocket = window.WebSocket;
let lastMicEvidence = -Infinity;
let validationSocket:WebSocket|undefined;
window.WebSocket = class extends NativeSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    if(String(url).includes("/agents/"))validationSocket=this;
    this.addEventListener("message", event => {
      if (typeof event.data === "string") {
        try {
          const message = JSON.parse(event.data);
          if (["source_gate_ready","transcript_start","transcript_delta","transcript_end","validation_ready","observability","tool_event","workflow_model_step","transcript", "transcript_interim", "transcript_end", "playback_interrupt", "status", "error", "turn_metrics", "model_usage", "completion_outcome", "gemini_ready", "gemini_input", "gemini_output", "gemini_turn_complete", "gemini_tool", "cloudflare_tool", "gemini_error"].includes(message.type)&&message.type!=="observability") void emit({ protocol: message, ms: performance.now() });
        } catch {}
      } else void emit({ audioReceivedMs: performance.now(), bytes: event.data.size ?? event.data.byteLength });
    });
  }
  send(data: string | ArrayBuffer | Blob | ArrayBufferView) {
    if (typeof data === "string") {
      const message = JSON.parse(data);
      if (["start_call", "end_call", "interrupt", "text_message"].includes(message.type)) void emit({ sent: message, ms: performance.now() });
    } else if(activePlayback() && performance.now()-lastMicEvidence>200) {
      lastMicEvidence=performance.now();
      void emit({microphoneFrameMs:lastMicEvidence,activePlayback:activePlayback(),bytes:data instanceof Blob?data.size:data.byteLength});
    }
    (NativeSocket.prototype.send as (payload: unknown) => void).call(this, data);
  }
};
let mic: AudioContext | undefined;
let output: MediaStreamAudioDestinationNode | undefined;
let deny = false;
const playing = new Map<AudioBufferSourceNode, () => boolean>();
const activePlayback = () => [...playing.values()].filter(isPlaying => isPlaying()).length;
const originalSource = AudioContext.prototype.createBufferSource;
AudioContext.prototype.createBufferSource = function () {
  const source = originalSource.call(this);
  if (this === mic) return source;
  const start = source.start.bind(source);
  const stop = source.stop.bind(source);
  let expectedEnd = 0;
  let scheduledStart = 0;
  source.start = (when = 0, ...args) => {
    start(when, ...args);
    scheduledStart = Math.max(this.currentTime, when);
    expectedEnd = scheduledStart + (source.buffer?.duration ?? 0);
    playing.set(source, () => this.currentTime >= scheduledStart && this.currentTime < expectedEnd);
    source.addEventListener("ended", () => playing.delete(source), { once: true });
    void emit({ outputStartMs: performance.now() + (scheduledStart - this.currentTime) * 1000, durationMs: (source.buffer?.duration ?? 0) * 1000 });
  };
  source.stop = (...args) => {
    void emit({ outputStopMs: performance.now(), active: playing.has(source) && this.currentTime >= scheduledStart && this.currentTime < expectedEnd, remainingAudioMs: Math.round((expectedEnd - this.currentTime) * 1000) });
    stop(...args);
  };
  return source;
};
navigator.mediaDevices.getUserMedia = async () => {
  if (deny) throw new DOMException("Synthetic denied permission", "NotAllowedError");
  if (!mic) {
    mic = new AudioContext();
    await mic.resume();
    output = mic.createMediaStreamDestination();
  }
  return output!.stream.clone();
};
const panel = document.createElement("aside");
panel.style.cssText = "padding:12px;border-top:1px solid #ddd;background:#fff;display:flex;gap:8px;flex-wrap:wrap";
document.body.appendChild(panel);
const result = document.createElement("output"); result.id = "fixture-result"; panel.appendChild(result);
function button(name: string, callback: () => Promise<void>) {
  const control = document.createElement("button");
  control.textContent = name; panel.appendChild(control);
  control.onclick = () => { void callback().catch(error => emit({ fixtureError: String(error) })); };
}
button("Test sign in", async () => {
  const reply = await fetch("/__test/login", { method: "POST" });
  if (!reply.ok) { result.textContent = "Use the preview access code for this run."; return; }
  location.reload();
});
button("Test resume prior session", async () => {
  const reply = await fetch("/__test/resume", { method: "POST" });
  if (!reply.ok) throw Error("No local resume cookie configured");
  location.reload();
});
button("Test denied mic", async () => { deny = true; supportElement("call")!.click(); });
button("Test allow mic", async () => { deny = false; });
async function inject(name: string, waitForOutput = false) {
  if (!mic || !output) throw Error("Start call first");
  const reply = await fetch("/__test/audio/" + name);
  if (!reply.ok) throw Error("Missing test audio: " + name);
  const data = await reply.arrayBuffer();
  const buffer = await mic.decodeAudioData(data);
  if (waitForOutput) {
    const deadline = performance.now() + 45000;
    while (!activePlayback() && performance.now() < deadline) await new Promise(requestAnimationFrame);
    if (!activePlayback()) throw Error("No active playback");
  }
  result.textContent = "Running " + name;
  const start = performance.now();
  const source = mic.createBufferSource(); source.buffer = buffer; source.connect(output);
  const observations: number[] = [];
  let active = true;
  let minSample = 0, maxSample = 0;
  function sample() {
    const canvas = supportElement("waveform") as HTMLCanvasElement;
    const range = Number(canvas.dataset.range);
    observations.push(range);
    minSample = Math.min(minSample, Number(canvas.dataset.min));
    maxSample = Math.max(maxSample, Number(canvas.dataset.max));
    if (active) requestAnimationFrame(sample);
  }
  sample();
  void emit({ fixtureStart: name, ms: start, activePlayback: activePlayback(), seconds: buffer.duration });
  source.start();
  source.onended = () => {
    active = false;
    result.textContent = "Finished " + name;
    void emit({ fixtureEnd: name, ms: performance.now(), samples: observations.length, minRange: Math.min(...observations), maxRange: Math.max(...observations), minSample, maxSample });
  };
}
button("Test recall chat", () => inject("recall"));
button("Test remember voice", () => inject("remember"));
button("Test interrupt", () => inject("interrupt", true));
button("Test silence", () => inject("silence"));
button("Test case lookup", () => inject("tool"));
button("Test clarify policy", () => inject("day3-account"));
button("Test clarify annual plan", () => inject("day3-annual"));
button("Test shorten reply", () => inject("react-shorten", true));
for(const mode of ["normal","timeout","provider_rate_limit","tool_failure","action_unknown"])button("Fixture "+mode,async()=>{if(!validationSocket||validationSocket.readyState!==WebSocket.OPEN)throw Error("No validation socket");validationSocket.send(JSON.stringify({type:"validation_set",mode}));result.textContent="Requested fixture "+mode;});

export {};




for(const hold of [true,false])button(hold?"Test hold source":"Test release source",async()=>{validationSocket?.send(JSON.stringify({type:"test_source_gate",hold}));});

button("Test annual interruption",()=>inject("day3-annual",true));

button("Test immediate account call",async()=>{supportElement("call")!.click();const ready=performance.now()+5000;while(supportElement("status")?.textContent?.toLowerCase()!=="listening"&&performance.now()<ready)await new Promise(requestAnimationFrame);if(supportElement("status")?.textContent?.toLowerCase()!=="listening")throw Error("Call did not become ready");await Promise.all([inject("day3-annual",true),inject("day3-account")]);});

button("Test immediate annual recovery",async()=>{supportElement("call")!.click();const ready=performance.now()+5000;while(supportElement("status")?.textContent?.toLowerCase()!=="listening"&&performance.now()<ready)await new Promise(requestAnimationFrame);if(supportElement("status")?.textContent?.toLowerCase()!=="listening")throw Error("Call did not become ready");await inject("integrated-annual");});

button("Test immediate refund interruption",async()=>{supportElement("call")!.click();const ready=performance.now()+5000;while(supportElement("status")?.textContent?.toLowerCase()!=="listening"&&performance.now()<ready)await new Promise(requestAnimationFrame);if(supportElement("status")?.textContent?.toLowerCase()!=="listening")throw Error("Call did not become ready");await Promise.all([inject("day3-annual",true),inject("day3-annual")]);});
