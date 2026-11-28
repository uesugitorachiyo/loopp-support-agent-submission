// Test-only instrumentation. The production asset contains none of this code.
const widget = document.querySelector("loopp-support");
const output = document.querySelector("#fixture-state");
let socket, mic, stream;
let opened = 0, closed = 0, starts = 0, playbackInterrupts = 0, audioReplies = 0, pcmFrames = 0;
let oldTurnWaiting = false, correctedTurnWaiting = false;
const holdFirstMicrophone = new URLSearchParams(location.search).has("hold-mic");
const releaseButton = document.querySelector("#release-microphone");

function status() {
    output.textContent = JSON.stringify({
        opened, closed, starts, playbackInterrupts, audioReplies, pcmFrames,
        liveTracks: stream?.getTracks().filter(track => track.readyState === "live").length ?? 0,
        oldTurnWaiting, correctedTurnWaiting
    });
}

window.WebSocket = class extends WebSocket {
    constructor(url, protocols) {
        super(url, protocols);
        socket = this;
        this.addEventListener("open", () => { opened++; status(); });
        this.addEventListener("close", () => { closed++; status(); });
        this.addEventListener("message", event => {
            if (typeof event.data !== "string") { audioReplies++; status(); return; }
            const message = JSON.parse(event.data);
            if (message.type === "playback_interrupt") playbackInterrupts++;
            if (message.type === "test_recovery_source_waiting") oldTurnWaiting = true;
            if (message.type === "test_recovery_model_waiting") correctedTurnWaiting = true;
            if (message.type === "test_recovery_budget_filled") document.dispatchEvent(new Event("visibilitychange"));
            status();
        });
    }
    send(data) {
        if (typeof data !== "string") { pcmFrames++; status(); }
        return super.send(data);
    }
};

navigator.mediaDevices.getUserMedia = async () => {
    starts++;
    if (holdFirstMicrophone && starts === 1) {
        status();
        await new Promise(resolve => {
            releaseButton.hidden = false;
            releaseButton.onclick = () => { releaseButton.hidden = true; resolve(); };
        });
    }
    mic ??= new AudioContext();
    const destination = mic.createMediaStreamDestination();
    stream = destination.stream;
    for (const track of stream.getTracks()) {
        const stop = track.stop.bind(track);
        track.stop = () => { stop(); status(); };
    }
    const tone = mic.createOscillator();
    const gain = mic.createGain();
    gain.gain.value = 0.18;
    tone.connect(gain).connect(destination);
    tone.start();
    tone.stop(mic.currentTime + 8);
    status();
    return stream;
};
function send(type, extra = {}) {
    socket?.send(JSON.stringify({ type, ...extra }));
}
document.querySelector("#speech").onclick = () => {
    const button = document.querySelector("#speech");
    if (!oldTurnWaiting) {
        send("test_recovery_speech", { text: "What are the trial and export limits?" });
        button.textContent = "Interrupt with correction";
    } else if (!correctedTurnWaiting) {
        send("test_recovery_speech", { text: "The annual trial subscription." });
        button.textContent = "Release corrected reply";
    } else {
        send("test_recovery_release_source");
        send("test_recovery_release_model");
        oldTurnWaiting = correctedTurnWaiting = false;
        button.textContent = "Send synthetic speech";
    }
};
document.querySelector("#move").onclick = () => document.body.appendChild(widget);
const budgetSteps = [19000, 19869, 20000];
const budgetLabels = ["Leave 131 reservations", "Use 100% allowance", "Allowance fixture complete"];
let budgetStep = 0;
document.querySelector("#budget").onclick = event => {
    if (socket?.readyState !== WebSocket.OPEN || budgetStep === budgetSteps.length) return;
    send("test_recovery_budget_fill", { target: budgetSteps[budgetStep] });
    event.currentTarget.textContent = budgetLabels[budgetStep++];
};
document.querySelector("#toggle").onclick = event => {
    if (widget.isConnected) widget.remove();
    else document.body.appendChild(widget);
    event.currentTarget.textContent = widget.isConnected ? "Remove widget" : "Restore widget";
};
status();
