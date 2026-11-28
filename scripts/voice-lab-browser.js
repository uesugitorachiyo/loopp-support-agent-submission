const element = (id) => document.getElementById(id);
const modes = [...document.querySelectorAll('[name=mode]')];
const mode = () => modes.find(input => input.checked).value;
const record = element("record");
const file = element("file");
const run = element("run");
const login = element("login");
const audio = element("audio");
const status = (message) => { element("status").textContent = message; };
let recording, sample, busy = false, playbackUrl;
let cloudSession = false;

function render() {
    const cloud = mode() === "cloud";
    element("route-note").textContent = cloud
        ? "Running this test sends the recording and reply text to Cloudflare Workers AI."
        : "Audio and replies stay on this PC.";
    login.hidden = !cloud || cloudSession;
    run.disabled = busy || !!recording || !sample || (cloud && !cloudSession);
    modes.forEach(input => { input.disabled = busy || !!recording; });
    file.disabled = busy || !!recording;
    record.disabled = busy;
}
modes.forEach(input => input.addEventListener("change", async () => {
    render();
    if (mode() !== "cloud") return;
    try {
        cloudSession = (await fetch("/api/session", { cache: "no-store" })).ok;
    } catch { cloudSession = false; }
    render();
}));
login.addEventListener("submit", async event => {
    event.preventDefault();
    const input = element("access");
    const button = login.querySelector("button");
    const code = input.value;
    input.value = "";
    button.disabled = true;
    try {
        const response = await fetch("/api/login", { method: "POST", body: code });
        cloudSession = response.ok;
        status(response.ok ? "Cloudflare preview signed in" : "Preview sign-in failed (" + response.status + ")");
    } catch { status("Could not reach the preview"); }
    finally { button.disabled = false; render(); }
});
record.addEventListener("click", async () => {
    if (recording) {
        if (recording.state === "recording") recording.stop();
        return;
    }
    let stream;
    try {
        record.disabled = true;
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true } });
        const recorder = new MediaRecorder(stream);
        const chunks = [];
        recorder.ondataavailable = event => chunks.push(event.data);
        recorder.onstop = () => {
            clearTimeout(timer);
            stream.getTracks().forEach(track => track.stop());
            recording = undefined;
            sample = new Blob(chunks, { type: recorder.mimeType });
            record.textContent = "Record";
            element("sample").textContent = "Recording ready. It can be reused with either route.";
            render();
        };
        recorder.start();
        recording = recorder;
        const timer = setTimeout(() => { if (recorder.state === "recording") recorder.stop(); }, 19500);
        record.textContent = "Stop recording";
        render();
    } catch {
        stream?.getTracks().forEach(track => track.stop());
        status("Could not start the microphone. Check browser permission or choose an audio file.");
        render();
    }
});
file.addEventListener("change", () => {
    sample = file.files[0];
    element("sample").textContent = sample ? "Selected " + sample.name : "Choose a recording.";
    render();
});

async function wav(blob) {
    if (blob.size > 12 * 1024 * 1024) throw Error("Choose a file up to 12 MB.");
    const context = new AudioContext();
    let decoded;
    try { decoded = await context.decodeAudioData(await blob.arrayBuffer()); }
    finally { await context.close(); }
    const count = Math.ceil(decoded.duration * 16000);
    if (!count || count > 320000) throw Error("Choose audio up to 20 seconds.");
    const resampler = new OfflineAudioContext(1, count, 16000);
    const source = resampler.createBufferSource();
    source.buffer = decoded;
    source.connect(resampler.destination);
    source.start();
    const samples = (await resampler.startRendering()).getChannelData(0);
    const buffer = new ArrayBuffer(44 + count * 2);
    const header = new DataView(buffer);
    header.setUint32(0, 0x52494646); header.setUint32(4, buffer.byteLength - 8, true);
    header.setUint32(8, 0x57415645); header.setUint32(12, 0x666d7420);
    header.setUint32(16, 16, true); header.setUint16(20, 1, true); header.setUint16(22, 1, true);
    header.setUint32(24, 16000, true); header.setUint32(28, 32000, true);
    header.setUint16(32, 2, true); header.setUint16(34, 16, true);
    header.setUint32(36, 0x64617461); header.setUint32(40, count * 2, true);
    for (let i = 0; i < count; i++)
        header.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
    return buffer;
}

run.addEventListener("click", async () => {
    const cloud = mode() === "cloud";
    const route = cloud ? "/api/voice-lab/" : "/__voice-local/";
    const label = cloud ? "Cloudflare" : "Local";
    const times = [];
    async function request(operation, input, parser) {
        const start = performance.now();
        const binary = input instanceof ArrayBuffer;
        const response = await fetch(route + operation, {
            method: "POST",
            headers: { "Content-Type": binary ? "audio/wav" : "application/json" },
            body: binary ? input : JSON.stringify({ text: input }),
            signal: AbortSignal.timeout(55000),
        });
        if (!response.ok) {
            if (cloud && response.status === 401) cloudSession = false;
            const info = await response.json().catch(() => ({}));
            throw Error(info.error ?? label + " " + operation + " failed (" + response.status + ")");
        }
        const result = await parser(response);
        times.push(operation.toUpperCase() + " " + Math.round(performance.now() - start) + " ms");
        element("timing").textContent = times.join(" · ");
        return result;
    }
    busy = true;
    status(label + " · preparing audio");
    for (const field of ["transcript", "reply", "timing"]) element(field).textContent = "—";
    audio.pause();
    audio.removeAttribute("src");
    audio.hidden = true;
    if (playbackUrl) URL.revokeObjectURL(playbackUrl);
    render();
    try {
        const samples = await wav(sample);
        status(label + " · transcribing");
        const { text } = await request("stt", samples, response => response.json());
        if (!text?.trim()) throw Error("No English speech was detected.");
        element("transcript").textContent = text;
        status(label + " · generating reply");
        const { text: reply } = await request("reply", text.slice(0, 1000), response => response.json());
        if (!reply?.trim()) throw Error("Qwen returned an empty reply.");
        element("reply").textContent = reply;
        status(label + " · synthesizing");
        const speech = await request("tts", reply.slice(0, 1000), response => response.blob());
        playbackUrl = URL.createObjectURL(speech);
        audio.src = playbackUrl;
        audio.hidden = false;
        status(label + " · complete");
        void audio.play().catch(() => status(label + " · complete. Press play to listen."));
    } catch (error) { status(label + " · " + error.message); }
    finally { busy = false; render(); }
});
render();
