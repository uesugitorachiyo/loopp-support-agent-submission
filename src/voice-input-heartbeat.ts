import type { Transcriber } from "agents/voice";

// Keep the continuous PCM stream active during transport gaps. The call timer
// still owns its lifetime. Real frames take priority over generated silence.
export function withPcmHeartbeat(provider: Transcriber): Transcriber {
    return {
        createSession(options) {
            let lastFrameAt = Date.now();
            let timer: ReturnType<typeof setInterval> | undefined;
            let stopped = false;
            const stop = () => {
                stopped = true;
                clearInterval(timer);
            };
            const session = provider.createSession({
                ...options,
                onFatalError(error) {
                    if (stopped) return;
                    stop();
                    options?.onFatalError?.(error);
                }
            });
            const silence = new ArrayBuffer(6400); // 200 ms of signed 16-bit PCM at 16 kHz.
            return {
                async waitUntilReady() {
                    await session.waitUntilReady?.();
                    if (stopped || timer !== undefined) return;
                    timer = setInterval(() => {
                        if (Date.now() - lastFrameAt < 400) return;
                        try {
                            session.feed(silence);
                        } catch (error) {
                            stop();
                            options?.onFatalError?.(error instanceof Error ? error : Error("Speech input disconnected"));
                        }
                    }, 200);
                },
                feed(frame) {
                    if (stopped) return;
                    lastFrameAt = Date.now();
                    session.feed(frame);
                },
                close() {
                    stop();
                    session.close();
                },
                updateAgentContext(text) {
                    if (!stopped) session.updateAgentContext?.(text);
                }
            };
        }
    };
}
