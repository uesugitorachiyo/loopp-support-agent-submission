import { aiBudgetError } from "./ai-budget";

const sampleRate = 16000;
const maxAudioBytes = 44 + sampleRate * 2 * 20;
const noCache = { "Cache-Control": "no-store" };

export async function voiceLabCloud(request: Request, ai: Ai) {
    const operation = new URL(request.url).pathname.split("/").pop();
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (!["stt", "reply", "tts"].includes(operation ?? "")) return new Response(null, { status: 404 });
    const limit = operation === "stt" ? maxAudioBytes : 8192;
    const reader = request.body?.getReader();
    if (!reader) return new Response("Missing input", { status: 400 });
    const body = new Uint8Array(limit);
    let size = 0;
    for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (size + value.length > limit) {
            await reader.cancel();
            return new Response("Input exceeded the test limit", { status: 413 });
        }
        body.set(value, size);
        size += value.length;
    }
    const run = ai.run.bind(ai) as (name: string, input: unknown, options?: unknown) => Promise<unknown>;
    try {
        if (operation === "stt") {
            const view = new DataView(body.buffer);
            if (size <= 44 || size % 2 || view.getUint32(0) !== 0x52494646 ||
                view.getUint32(8) !== 0x57415645 || view.getUint32(12) !== 0x666d7420 ||
                view.getUint32(16, true) !== 16 || view.getUint16(20, true) !== 1 ||
                view.getUint16(22, true) !== 1 || view.getUint32(24, true) !== sampleRate ||
                view.getUint16(34, true) !== 16 || view.getUint32(36) !== 0x64617461 ||
                view.getUint32(40, true) !== size - 44 || view.getUint32(4, true) !== size - 8)
                return new Response("Expected 16 kHz mono PCM WAV", { status: 400 });
            let binary = "";
            for (let i = 0; i < size; i += 16384)
                binary += String.fromCharCode(...body.subarray(i, Math.min(size, i + 16384)));
            const result = await run("@cf/openai/whisper-large-v3-turbo", {
                audio: btoa(binary), language: "en",
            }, { signal: request.signal }) as { text?: string };
            const text = result.text;
            if (typeof text !== "string") throw Error("Invalid transcription response");
            return Response.json({ text }, { headers: noCache });
        }
        let text: unknown;
        try { text = JSON.parse(new TextDecoder().decode(body.subarray(0, size)))?.text; }
        catch { return new Response("Invalid JSON", { status: 400 }); }
        if (typeof text !== "string" || !text.trim() || text.length > 1000)
            return new Response("Expected short text", { status: 400 });
        if (operation === "reply") {
            const result = await run("@cf/qwen/qwen3.8-27b", {
                messages: [
                    { role: "system", content: "This is an English voice test. Reply plainly in one short sentence." },
                    { role: "user", content: text },
                ],
                max_tokens: 96, temperature: 0, chat_template_kwargs: { enable_thinking: false },
            }, { signal: request.signal }) as { response?: string; choices?: { message?: { content?: string } }[] };
            const reply = result.response ?? result.choices?.[0]?.message?.content;
            if (typeof reply !== "string" || !reply.trim()) throw Error("Invalid reply");
            return Response.json({ text: reply.trim() }, { headers: noCache });
        }
        const result = await run("@cf/deepgram/aura-1", { text, speaker: "asteria", encoding: "mp3" },
            { returnRawResponse: true, signal: request.signal }) as Response;
        const type = result.headers.get("Content-Type");
        if (!result.ok || !type?.startsWith("audio/")) throw Error("Invalid synthesis response");
        return new Response(result.body, { headers: { ...noCache, "Content-Type": type } });
    } catch (error) {
        const budget = aiBudgetError(error);
        const details = error instanceof Error ? error.message : "";
        const providerCode = details.match(/(?:code:?\s*|\()(\d{3,6})(?:\)|\b)/i)?.[1];
        console.warn("Voice lab inference failure", operation, budget?.code ?? providerCode ?? (details.startsWith("Invalid ") ? details : "unclassified"));
        return Response.json({ error: budget ? "Cloudflare voice test budget: " + budget.code : "Cloudflare inference failed" },
            { status: budget?.statusCode ?? 502, headers: noCache });
    }
}
