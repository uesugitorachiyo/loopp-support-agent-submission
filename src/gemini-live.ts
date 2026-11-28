import { lookupDemoCase, lookupDescription, lookupInstruction, lookupName } from "./voice-benchmark.ts";

const model = "gemini-3.8-live";
const socketPath = "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export function geminiSetup() {
  return { setup: {
    model: "models/" + model,
    generationConfig: { responseModalities: ["AUDIO"] },
    systemInstruction: { parts: [{ text: "You are Loopp, an English-only support demo. Reply in one short English sentence unless asked for more detail. Remember labels. " + lookupInstruction }] },
    inputAudioTranscription: { languageCodes: ["en-US"] },
    outputAudioTranscription: {},
    tools: [{ functionDeclarations: [{
      name: lookupName, description: lookupDescription,
      parameters: { type: "OBJECT", properties: { case_id: { type: "STRING", description: "Case identifier, such as LP-1042" } }, required: ["case_id"] }
    }] }]
  } };
}

interface LiveMessage {
  setupComplete?: object;
  serverContent?: {
    interrupted?: boolean; turnComplete?: boolean;
    inputTranscription?: { text?: string }; outputTranscription?: { text?: string };
    modelTurn?: { parts?: { inlineData?: { mimeType: string; data: string } }[] };
  };
  toolCall?: { functionCalls?: { id: string; name: string; args?: { case_id?: unknown } }[] };
  usageMetadata?: object;
}

let active = false;

export function openGeminiLive(request: Request, key: string) {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("WebSocket required", { status: 426 });
  if (active) return new Response("A Gemini test call is already running", { status: 429 });
  active = true;
  const [client, browser] = Object.values(new WebSocketPair());
  browser.accept();
  let google: WebSocket | undefined;
  let ready = false;
  let done = false;
  let bytes = 0;
  let textTurns = 0;
  const toolResults = new Map<string, { name: string; id: string; response: object }>();
  const notify = (message: object) => { if (browser.readyState === WebSocket.OPEN) browser.send(JSON.stringify(message)); };
  const stop = () => {
    if (done) return;
    done = true;
    active = false;
    clearTimeout(timer);
    for (const socket of [google, browser]) if (socket?.readyState === WebSocket.OPEN) socket.close(1000, "Test call ended");
  };
  const fail = () => { notify({ type: "gemini_error", text: "Gemini Live connection or protocol failed." }); stop(); };
  const timer = setTimeout(stop, 25_000);
  const send = (message: object) => google!.send(JSON.stringify(message));
  browser.addEventListener("close", stop);
  browser.addEventListener("error", stop);
  browser.addEventListener("message", event => {
    if (!ready || done) return;
    try {
      if (event.data instanceof ArrayBuffer) {
        const pcm = new Uint8Array(event.data);
        bytes += pcm.length;
        if (!pcm.length || pcm.length % 2 || pcm.length > 8192 || bytes > 800_000) return stop();
        let raw = "";
        for (const byte of pcm) raw += String.fromCharCode(byte);
        send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: btoa(raw) } } });
        return;
      }
      if (typeof event.data !== "string" || event.data.length > 2048) return stop();
      const { text } = JSON.parse(event.data);
      if (typeof text !== "string" || !text.trim() || text.length > 1000 || ++textTurns > 3) return stop();
      send({ realtimeInput: { text } });
    } catch { fail(); }
  });

  async function connect() {
    const response = await fetch(socketPath, {
      headers: { Upgrade: "websocket", "x-goog-api-key": key },
      signal: AbortSignal.timeout(8000)
    });
    google = response.webSocket ?? undefined;
    if (!google) throw Error("Gemini did not upgrade");
    google.accept();
    if (done) { google.close(1000); return; }
    google.addEventListener("close", fail);
    google.addEventListener("error", fail);
    google.addEventListener("message", ({ data }) => {
      if (done) return;
      try {
        const message: LiveMessage = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
        if (message.setupComplete) { ready = true; notify({ type: "gemini_ready" }); }
        const content = message.serverContent;
        if (content?.interrupted) notify({ type: "playback_interrupt" });
        if (content?.inputTranscription?.text) notify({ type: "gemini_input", text: content.inputTranscription.text });
        if (content?.outputTranscription?.text) notify({ type: "gemini_output", text: content.outputTranscription.text });
        if (!content?.interrupted) for (const part of content?.modelTurn?.parts ?? []) {
          const audio = part.inlineData;
          if (audio?.mimeType.startsWith("audio/pcm")) browser.send(Uint8Array.from(atob(audio.data), value => value.charCodeAt(0)));
        }
        if (content?.turnComplete) notify({ type: "gemini_turn_complete" });
        if (message.usageMetadata) notify({ type: "model_usage", usage: message.usageMetadata });
        const calls = message.toolCall?.functionCalls;
        if (calls?.length) {
          if (calls.length > 4) return stop();
          const functionResponses = calls.map(({ id, name, args }) => {
            if (!id || typeof id !== "string" || name !== lookupName) throw Error("Unexpected function");
            const previous = toolResults.get(id);
            if (previous) return previous;
            if (toolResults.size >= 4) throw Error("Tool allowance exceeded");
            const { caseId, found, result } = lookupDemoCase(args?.case_id);
            const reply = { id, name, response: result };
            toolResults.set(id, reply);
            notify({ type: "gemini_tool", name, caseId, found });
            return reply;
          });
          send({ toolResponse: { functionResponses } });
        }
      } catch { fail(); }
    });
    send(geminiSetup());
  }
  void connect().catch(fail);
  return new Response(null, { status: 101, webSocket: client });
}
