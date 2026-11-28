import { VOICE_GREETING } from "./voice-greeting.ts";
import { previewCallMilliseconds } from "./conversation.ts";

// Application admission budget, shared by every session using the same D1.
// Reservations are conservative estimates, not Cloudflare's billing counter.
export const DAILY_NEURON_LIMIT = 400_000;
export const MAX_CONFIGURED_DAILY_NEURONS = 400_000;
export const BUDGET_PRICE_BASIS = "2026-11-24";
export const BUDGET_SCHEMA = "CREATE TABLE IF NOT EXISTS loopp_ai_daily_budget (day TEXT PRIMARY KEY, reserved_neurons INTEGER NOT NULL, baseline_neurons INTEGER NOT NULL, limit_neurons INTEGER NOT NULL)";
const MARKER = Symbol("loopp-budgeted-ai");
const encoder = new TextEncoder();
export interface BudgetSettings {
    PREVIEW_CALL_SECONDS?: string;
    AI_DAILY_NEURON_LIMIT?: string;
    AI_BUDGET_INITIAL_DAY?: string;
    AI_BUDGET_INITIAL_NEURONS?: string;
    AI_BUDGET_ENFORCEMENT?: string;
    AI_BUDGET_BYPASS_UNTIL?: string;
}
export class DailyAIBudgetError extends Error {
    name = "DailyAIBudgetError";
    statusCode: number;
    code: "exhausted" | "unavailable" | "unsupported" | "invalid_input";
    constructor(code: DailyAIBudgetError["code"], message: string) {
        super(message); this.code = code; this.statusCode = code === "exhausted" ? 429 : 503;
    }
}
export function aiBudgetError(error: unknown): DailyAIBudgetError | undefined {
    let current = error;
    for (let n = 0; n < 6 && current && typeof current === "object"; n++) {
        const item = current as { name?: string; code?: string; cause?: unknown };
        if (item.name === "DailyAIBudgetError" && ["exhausted", "unavailable", "unsupported", "invalid_input"].includes(item.code ?? "")) return current as DailyAIBudgetError;
        current = item.cause;
    }
}
function invalid(message: string): never { throw new DailyAIBudgetError("invalid_input", message); }
function policy(settings: BudgetSettings, now: number) {
    const mode = settings.AI_BUDGET_ENFORCEMENT?.trim() || "on";
    if (mode !== "on" && mode !== "off") invalid("Invalid AI budget enforcement mode.");
    const expiry = settings.AI_BUDGET_BYPASS_UNTIL?.trim();
    const expires = expiry ? Date.parse(expiry) : NaN;
    if (mode === "off" && (!expiry || !Number.isFinite(expires) || !/Z$/.test(expiry))) invalid("A UTC expiry is required for temporary AI budget bypass.");
    if (mode === "off" && expires > now + 4 * 60 * 60 * 1000) invalid("AI budget bypass cannot exceed four hours.");
    const enforcementEnabled = mode !== "off" || expires <= now;
    const limit = !settings.AI_DAILY_NEURON_LIMIT?.trim() ? DAILY_NEURON_LIMIT : Number(settings.AI_DAILY_NEURON_LIMIT);
    if (!Number.isInteger(limit) || limit < 0 || limit > MAX_CONFIGURED_DAILY_NEURONS) invalid("Invalid application AI budget configuration.");
    const initialDay = settings.AI_BUDGET_INITIAL_DAY;
    const initial = settings.AI_BUDGET_INITIAL_NEURONS === undefined ? 0 : Number(settings.AI_BUDGET_INITIAL_NEURONS);
    if (!Number.isSafeInteger(initial) || initial < 0 || initial > 100_000_000 || initial && !initialDay) invalid("Invalid initial AI usage configuration.");
    if (initialDay && (!/^\d{4}-\d{2}-\d{2}$/.test(initialDay) || !Number.isFinite(Date.parse(initialDay + "T00:00:00Z")) || new Date(initialDay + "T00:00:00Z").toISOString().slice(0, 10) !== initialDay)) invalid("Invalid initial AI usage day.");
    return { limit, initialDay, initial, enforcementEnabled, bypassExpiresAt: mode === "off" ? new Date(expires).toISOString() : undefined };
}
export class DailyAIBudget {
    private schema?: Promise<unknown>;
    private db: D1Database | undefined;
    private settings: BudgetSettings;
    private now: () => number;
    constructor(db: D1Database | undefined, settings: BudgetSettings = {}, now = Date.now) { this.db = db; this.settings = settings; this.now = now; }
    private day() { const stamp = this.now(); if (!Number.isFinite(stamp)) invalid("AI budget clock is unavailable."); return new Date(stamp).toISOString().slice(0, 10); }
    private async ready() {
        if (!this.db) throw new DailyAIBudgetError("unavailable", "AI budget storage is not configured; no AI request was sent.");
        await (this.schema ??= this.db.prepare(BUDGET_SCHEMA).run());
        return this.db;
    }
    async reserve(neurons: number) {
        if (!Number.isSafeInteger(neurons) || neurons <= 0) invalid("Invalid AI reservation.");
        const p = policy(this.settings, this.now()), day = this.day(), baseline = day === p.initialDay ? p.initial : 0;
        try {
            const db = await this.ready();
            // Initialization can only increase the baseline or lower today's cap.
            await db.prepare("INSERT INTO loopp_ai_daily_budget VALUES (?,0,?,?) ON CONFLICT(day) DO UPDATE SET baseline_neurons=MAX(baseline_neurons,excluded.baseline_neurons),limit_neurons=MIN(limit_neurons,excluded.limit_neurons)").bind(day, baseline, p.limit).run();
            // One conditional SQL mutation arbitrates all concurrent rooms/isolates.
            const row = await db.prepare("UPDATE loopp_ai_daily_budget SET reserved_neurons=reserved_neurons+? WHERE day=? AND (?=0 OR reserved_neurons+baseline_neurons+?<=MIN(limit_neurons,?)) RETURNING reserved_neurons,baseline_neurons,limit_neurons").bind(neurons, day, p.enforcementEnabled ? 1 : 0, neurons, p.limit).first<{ reserved_neurons: number; baseline_neurons: number; limit_neurons: number }>();
            if (!row) throw new DailyAIBudgetError("exhausted", "Today's application AI budget is exhausted. No additional AI request was sent.");
            return { day, reservationNeurons: neurons, reservedNeurons: row.reserved_neurons, baselineNeurons: row.baseline_neurons, limitNeurons: row.limit_neurons };
        } catch (error) {
            if (error instanceof DailyAIBudgetError) throw error;
            throw new DailyAIBudgetError("unavailable", "AI budget storage could not verify a reservation; no AI request was sent.");
        }
    }
    async snapshot() {
        const p = policy(this.settings, this.now()), day = this.day();
        try {
            const db = await this.ready();
            const row = await db.prepare("SELECT reserved_neurons,baseline_neurons,limit_neurons FROM loopp_ai_daily_budget WHERE day=?").bind(day).first<{ reserved_neurons: number; baseline_neurons: number; limit_neurons: number }>();
            const reserved = row?.reserved_neurons ?? 0, baseline = Math.max(row?.baseline_neurons ?? 0, day === p.initialDay ? p.initial : 0), limit = Math.min(p.limit, row?.limit_neurons ?? p.limit);
            return { day, resetAt: new Date(Date.parse(day + "T00:00:00Z") + 86400000).toISOString(), enforcementEnabled: p.enforcementEnabled, bypassExpiresAt: p.bypassExpiresAt, limitNeurons: limit, reservedNeurons: reserved, baselineNeurons: baseline, remainingReservationNeurons: Math.max(0, limit - reserved - baseline), accounting: "conservative pre-dispatch reservations; no automatic refunds", providerReportedUsage: false, scope: "guarded Workers AI calls sharing this application's D1" };
        } catch (error) {
            if (error instanceof DailyAIBudgetError) throw error;
            throw new DailyAIBudgetError("unavailable", "AI budget status is unavailable.");
        }
    }
}

export const DEEPSEEK_FLASH = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

const DEFAULT_FLUX_WINDOW_MS = 60_000;

function fluxWindow(callSeconds?: string) {
    const callMs = previewCallMilliseconds(callSeconds);
    // The app timer starts after STT setup. Give longer calls a small paid
    // teardown margin so the app presents its normal five-minute exit.
    return callMs > DEFAULT_FLUX_WINDOW_MS ? callMs + 5_000 : DEFAULT_FLUX_WINDOW_MS;
}

export function reservationFor(model: string, input: unknown, options?: unknown, sttWindowMs = DEFAULT_FLUX_WINDOW_MS) {
    const body = input as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) invalid("AI input cannot be budgeted.");
    if (model === "@cf/openai/whisper-large-v3-turbo") {
        if (typeof body.audio !== "string" || !body.audio.length || body.audio.length > 853392 ||
            Object.keys(body).some(key => !["audio", "language"].includes(key)))
            invalid("Only bounded WAV transcription is budgeted.");
        return 20; // 20 seconds at 46.63 Neurons/minute, rounded up with margin.
    }
    let bytes: number;
    try { bytes = encoder.encode(JSON.stringify(body)).length; } catch { return invalid("AI input cannot be budgeted."); }
    if (bytes > 65_536) invalid("AI input exceeds this preview's budgeted size.");
    // Estimate input tokens from UTF-8 bytes plus a template/tool allowance.
    // Add 25% and retain the reservation; this is not a provider billing bound.
    if (model === "@cf/qwen/qwen3.8-27b" || model === DEEPSEEK_FLASH) {
        const maximum = body.max_tokens ?? body.max_completion_tokens;
        if (!Number.isInteger(maximum) || Number(maximum) < 1 || Number(maximum) > 1024 || body.max_tokens !== undefined && body.max_completion_tokens !== undefined && body.max_tokens !== body.max_completion_tokens) invalid("A bounded AI output limit (1–1024) is required.");
        if (model === DEEPSEEK_FLASH && body.reasoning_effort !== "none") invalid("DeepSeek Flash reasoning must be disabled for this preview.");
        // Retain the conservative Qwen reservation for this lower-priced preview model.
        return Math.ceil(((bytes + 1024) * 40909 / 1e6 + Number(maximum) * 290909 / 1e6) * 1.25);
    }
    if (model === "@cf/baai/bge-small-en-v1.5") {
        const text = typeof body.text === "string" ? [body.text] : body.text;
        if (!Array.isArray(text) || !text.length || text.length > 128 || text.some(t => typeof t !== "string")) invalid("Embedding input cannot be budgeted.");
        return Math.max(1, Math.ceil((bytes + text.length * 64) * 1841 / 1e6 * 1.25));
    }
    if (model === "@cf/deepgram/aura-1") {
        if (typeof body.text !== "string" || !body.text.length || body.text.length > 5000) invalid("TTS input cannot be budgeted.");
        return Math.ceil(body.text.length * 1363.64 / 1000 * 1.25);
    }
    if (model === "@cf/deepgram/flux") {
        if (!(options as { websocket?: boolean } | undefined)?.websocket) invalid("Only bounded WebSocket STT is budgeted.");
        return Math.ceil(sttWindowMs * 1000 / DEFAULT_FLUX_WINDOW_MS);
    }
    throw new DailyAIBudgetError("unsupported", "This AI model has no approved application budget rule.");
}

// Admission estimates for a normal bounded reply. Exact inputs are checked
// atomically at each provider dispatch, including larger or concurrent turns.
export const CHAT_REPLY_HEADROOM = reservationFor("@cf/qwen/qwen3.8-27b", {
    prompt: "x".repeat(4000), max_tokens: 128
}) + reservationFor("@cf/baai/bge-small-en-v1.5", { text: ["x".repeat(1000)] });
export const VOICE_REPLY_HEADROOM = CHAT_REPLY_HEADROOM +
    reservationFor("@cf/deepgram/aura-1", { text: "x".repeat(240) });
export const VOICE_START_HEADROOM = VOICE_REPLY_HEADROOM +
    reservationFor("@cf/deepgram/flux", {}, { websocket: true }) +
    reservationFor("@cf/deepgram/aura-1", { text: VOICE_GREETING });

type BudgetSnapshot = Pick<Awaited<ReturnType<DailyAIBudget["snapshot"]>>,
    "day" | "resetAt" | "baselineNeurons" | "reservedNeurons" | "limitNeurons" | "enforcementEnabled" | "remainingReservationNeurons">;
export function budgetAvailability(budget: BudgetSnapshot, callSeconds?: string) {
    const usedPercent = budget.limitNeurons === 0 ? 100 : Math.min(100,
        Math.floor((budget.baselineNeurons + budget.reservedNeurons) * 100 / budget.limitNeurons));
    const enabled = budget.enforcementEnabled;
    const chat = !enabled || budget.remainingReservationNeurons >= CHAT_REPLY_HEADROOM;
    const extraSttHeadroom = Math.ceil(fluxWindow(callSeconds) * 1000 / DEFAULT_FLUX_WINDOW_MS) - 1000;
    const voice = !enabled || budget.remainingReservationNeurons >= VOICE_START_HEADROOM + extraSttHeadroom;
    const level = !chat ? "blocked" : enabled && usedPercent >= 95 ? "warning" : "available";
    return { day: budget.day, resetAt: budget.resetAt, level, usedPercent, chat, voice } as const;
}
interface BudgetTimers { set(callback: () => void, milliseconds: number): unknown; clear(handle: unknown): void }
const timers: BudgetTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) };
export function budgetedAI(binding: Ai | undefined, db: D1Database | undefined, settings: BudgetSettings, options: { now?: () => number; timers?: BudgetTimers } = {}): Ai {
    if ((binding as unknown as Record<symbol, unknown> | undefined)?.[MARKER]) return binding!;
    const budget = new DailyAIBudget(db, settings, options.now), clock = options.timers ?? timers;
    const sttWindowMs = fluxWindow(settings.PREVIEW_CALL_SECONDS);
    return new Proxy((binding ?? {}) as Ai, { get(target, key) {
        if (key === MARKER) return true;
        if (key !== "run") { const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value; }
        return async (model: string, input: unknown, providerOptions?: unknown) => {
            if (typeof binding?.run !== "function") throw new DailyAIBudgetError("unavailable", "AI binding is not configured.");
            const reservation = reservationFor(model, input, providerOptions, sttWindowMs);
            const signal = (providerOptions as { signal?: AbortSignal } | undefined)?.signal;
            if (signal?.aborted) throw signal.reason ?? new DOMException("Interrupted", "AbortError");
            await budget.reserve(reservation);
            if (signal?.aborted) throw signal.reason ?? new DOMException("Interrupted", "AbortError");
            // Do not refund rejected, aborted, cached or usage-unknown work: a
            // provider may already have consumed resources. Never inspect streams.
            const result = await Reflect.apply(binding.run, binding, [model, input, providerOptions]);
            if (model === "@cf/deepgram/flux") {
                const socket = (result as { webSocket?: WebSocket })?.webSocket;
                if (socket) {
                    const timer = clock.set(() => { try { socket.close(1000, "Application STT budget window ended"); } catch { } }, sttWindowMs);
                    socket.addEventListener("close", () => clock.clear(timer), { once: true });
                }
            }
            return result;
        };
    } });
}
