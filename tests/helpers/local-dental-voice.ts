import type { Transcriber, TranscriberSessionOptions } from "agents/voice";

const pcmBytesPerMs = 32; // 16 kHz, mono, signed 16-bit PCM.
const maxAudio = 20_000 * pcmBytesPerMs;
const endPause = 1100 * pcmBytesPerMs;

function wav(frames: ArrayBuffer[], size: number) {
    const bytes = new Uint8Array(44 + size);
    const view = new DataView(bytes.buffer);
    const label = (at: number, value: string) => bytes.set(new TextEncoder().encode(value), at);
    label(0, "RIFF"); view.setUint32(4, 36 + size, true);
    label(8, "WAVEfmt "); view.setUint32(16,16,true);
    view.setUint16(20,1,true); view.setUint16(22,1,true);
    view.setUint32(24,16000,true); view.setUint32(28,32000,true);
    view.setUint16(32,2,true); view.setUint16(34,16,true);
    label(36,"data"); view.setUint32(40,size,true);
    let offset = 44;
    for (const frame of frames) {
        bytes.set(new Uint8Array(frame),offset);
        offset += frame.byteLength;
    }
    return bytes;
}

function audible(frame: ArrayBuffer) {
    const samples = new DataView(frame);
    let energy = 0;
    for (let i=0;i<frame.byteLength;i+=2) {
        const volume = samples.getInt16(i,true) / 32768;
        energy += volume * volume;
    }
    return energy / (frame.byteLength / 2) >= 0.0001;
}

export class LocalDentalVoice implements Transcriber {
    private readonly origin: string;
    constructor(base: string, private readonly keepAlive: (work: Promise<void>) => void) {
        const url = new URL(base);
        if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
            url.username || url.password || url.pathname !== "/" || url.search || url.hash)
            throw Error("Local speech requires a loopback origin");
        this.origin = url.origin;
    }

    async ready() {
        try {
            const reply = await fetch(this.origin + "/health", {redirect:"manual",signal:AbortSignal.timeout(2500)});
            if (!reply.ok) console.warn("Local speech health returned HTTP", reply.status);
            return reply.ok && (await reply.json() as {service?:string}).service === "loopp-local-speech";
        } catch (error) {
            console.warn("Local speech health check failed", String(error));
            return false;
        }
    }

    async synthesize(text: string, signal?: AbortSignal) {
        const response = await fetch(this.origin + "/tts", {
            method:"POST", redirect:"manual", headers:{"Content-Type":"application/json"},
            body:JSON.stringify({text}), signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000)
        });
        if (!response.ok || response.headers.get("Content-Type") !== "audio/wav") throw Error("Local speech synthesis failed");
        return response.arrayBuffer();
    }

    createSession(options: TranscriberSessionOptions = {}) {
        let closed = false;
        let frames: ArrayBuffer[] = [], size = 0, silence = 0, speech = 0;
        let started = false;
        let transcription: AbortController | undefined;
        const reset = () => { frames=[]; size=0; silence=0; speech=0; started=false; };
        const close = () => {
            closed = true;
            transcription?.abort();
            reset();
        };
        const finish = async () => {
            const audio = wav(frames,size);
            reset();
            const pending = new AbortController();
            transcription = pending;
            try {
                const response = await fetch(this.origin + "/stt", {
                    method:"POST", redirect:"manual", headers:{"Content-Type":"audio/wav"}, body:audio,
                    signal:AbortSignal.any([pending.signal,AbortSignal.timeout(12000)])
                });
                if (!response.ok) throw Error("Local speech recognition failed");
                const {text} = await response.json() as {text?:unknown};
                if (transcription === pending && !closed && typeof text === "string" && text.trim())
                    options.onUtterance?.(text.trim());
            } catch {
                if (transcription === pending && !closed && !pending.signal.aborted)
                    options.onFatalError?.(Error("Local speech recognition is unavailable."));
            } finally {
                if (transcription === pending) transcription = undefined;
            }
        };
        return {
            close,
            feed: (frame: ArrayBuffer) => {
                if (closed || !frame.byteLength || frame.byteLength % 2 || frame.byteLength > 32000) return;
                const voiced = audible(frame);
                if (!started) {
                    speech = voiced ? speech + frame.byteLength : 0;
                    if (speech >= 80 * pcmBytesPerMs) {
                        started = true;
                        transcription?.abort();
                        options.onSpeechStart?.();
                    }
                }
                frames.push(frame);
                size += frame.byteLength;
                if (!started) {
                    while (size > 250 * pcmBytesPerMs && frames.length > 1)
                        size -= frames.shift()!.byteLength;
                    return;
                }
                if (size > maxAudio) {
                    close();
                    options.onFatalError?.(Error("Local voice turns must be under 20 seconds."));
                    return;
                }
                silence = voiced ? 0 : silence + frame.byteLength;
                if (silence >= endPause) this.keepAlive(finish());
            }
        };
    }
}
