export function bindGeminiPreview() {
  const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const call = get<HTMLButtonElement>("call");
  const end = get<HTMLButtonElement>("end");
  const send = get<HTMLButtonElement>("send");
  const text = get<HTMLInputElement>("text");
  const status = get("status");
  const canvas = get<HTMLCanvasElement>("waveform");
  const draw = canvas.getContext("2d")!;
  const messages = get("messages");
  let current: { audio: AudioContext; mic?: MediaStream; socket?: WebSocket; nodes: Set<AudioBufferSourceNode>; next: number } | undefined;

  function discardPlayback(session: NonNullable<typeof current>) {
    for (const node of session.nodes) node.stop();
    session.nodes.clear();
    session.next = 0;
  }
  function close(message: string) {
    const prev = current;
    current = undefined;
    if (prev) {
      discardPlayback(prev);
      prev.socket?.close();
      prev.mic?.getTracks().forEach(track => track.stop());
      void prev.audio.close();
    }
    call.disabled = false;
    end.disabled = send.disabled = true;
    status.textContent = message;
    canvas.dataset.range = canvas.dataset.min = canvas.dataset.max = "0";
    draw.clearRect(0, 0, canvas.width, canvas.height);
  }
  function row(label: string, text: string) {
    const p = document.createElement("p");
    p.textContent = label + " " + text;
    messages.appendChild(p);
  }

  call.onclick = async () => {
    call.disabled = true;
    end.disabled = false;
    messages.replaceChildren();
    get("error").textContent = "";
    status.textContent = "Connecting to Gemini Live";
    const session: NonNullable<typeof current> = { audio: new AudioContext({ sampleRate: 16000 }), nodes: new Set(), next: 0 };
    current = session;
    try {
      await session.audio.resume();
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
      if (current !== session) { mic.getTracks().forEach(track => track.stop()); return; }
      session.mic = mic;
      const url = new URL("/api/gemini-live", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const socket = session.socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      socket.onclose = () => { if (current === session) close("Gemini Live call ended"); };
      socket.onerror = () => { if (current === session) { close("Gemini Live unavailable"); get("error").textContent = "Check the local Gemini API configuration."; } };
      let ready = false;
      const processAudio = session.audio.createScriptProcessor(512, 1, 1);
      session.audio.createMediaStreamSource(mic).connect(processAudio);
      processAudio.connect(session.audio.destination);
      processAudio.onaudioprocess = ({ inputBuffer }) => {
        if (current !== session || !ready || socket.readyState !== WebSocket.OPEN) return;
        if (socket.bufferedAmount > 32768) { close("Gemini Live network stalled"); return; }
        const samples = inputBuffer.getChannelData(0);
        const pcm = new DataView(new ArrayBuffer(samples.length * 2));
        let lo = 0;
        let hi = 0;
        draw.clearRect(0, 0, canvas.width, canvas.height);
        draw.beginPath();
        draw.strokeStyle = "#176451";
        samples.forEach((sample, i) => {
          lo = Math.min(lo, sample); hi = Math.max(hi, sample);
          pcm.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), true);
          const x = i * canvas.width / (samples.length - 1);
          const y = canvas.height * (0.5 - 0.45 * sample);
          if (i === 0) draw.moveTo(x, y); else draw.lineTo(x, y);
        });
        draw.stroke();
        canvas.dataset.range = String(hi - lo);
        canvas.dataset.min = String(lo);
        canvas.dataset.max = String(hi);
        socket.send(pcm.buffer);
      };
      let input = "", output = "";
      function finishTurn() {
        if (input) row("You", input);
        if (output) row("Gemini", output);
        input = output = "";
        get("interim").textContent = "";
      }
      socket.onmessage = ({ data }) => {
        if (current !== session) return;
        if (typeof data === "string") {
          const { type, text } = JSON.parse(data);
          if (type === "gemini_ready") { ready = true; send.disabled = false; status.textContent = "Gemini Live · listening"; }
          if (type === "gemini_input") { input += text; get("interim").textContent = input; }
          if (type === "gemini_output") output += text;
          if (type === "gemini_turn_complete") finishTurn();
          if (type === "playback_interrupt") { discardPlayback(session); finishTurn(); }
          if (type === "gemini_error") get("error").textContent = text;
          return;
        }
        if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength % 2) return;
        const pcm = new DataView(data);
        const outputBuffer = session.audio.createBuffer(1, pcm.byteLength / 2, 24000);
        const samples = outputBuffer.getChannelData(0);
        for (let i = 0; i < samples.length; i++) samples[i] = pcm.getInt16(i * 2, true) / 32768;
        const node = session.audio.createBufferSource();
        node.buffer = outputBuffer;
        node.connect(session.audio.destination);
        session.nodes.add(node);
        node.onended = () => session.nodes.delete(node);
        const start = Math.max(session.next, session.audio.currentTime + 0.035);
        node.start(start);
        session.next = start + outputBuffer.duration;
      };
    } catch { if (current === session) close("Microphone or audio setup failed"); }
  };
  end.onclick = () => close("Gemini Live call ended");
  get<HTMLFormElement>("chat").onsubmit = event => {
    event.preventDefault();
    if (current?.socket?.readyState === WebSocket.OPEN && !send.disabled && text.value.trim()) {
      current.socket.send(JSON.stringify({ text: text.value.trim() }));
      row("You", text.value.trim());
      text.value = "";
    }
  };
  window.addEventListener("pagehide", () => close("Gemini Live call ended"));
  status.textContent = "Gemini Live · English prototype";
  call.disabled = false;
}
