import { budgetAvailability, MAX_CONFIGURED_DAILY_NEURONS } from "../ai-budget.ts";

// Display/admission hints only. The shared server ledger authorizes every AI call.
export interface DetailedAICapacity {
    day: string;
    resetAt: string;
    limitNeurons: number;
    reservedNeurons: number;
    baselineNeurons: number;
    remainingReservationNeurons: number;
    providerReportedUsage: false;
    enforcementEnabled?: boolean;
    bypassExpiresAt?: string;
}
export interface PublicAICapacity {
    publicOnly: true; day: string; resetAt: string; level: "available" | "warning" | "blocked";
    usedPercent?: number; chat?: boolean; voice?: boolean;
}
export type AICapacity = DetailedAICapacity | PublicAICapacity;
export function readAICapacity(value: unknown): AICapacity {
    const publicData=value as PublicAICapacity|null;
    if(publicData?.publicOnly===true){
        if(!/^\d{4}-\d{2}-\d{2}$/.test(publicData.day)||!["available","warning","blocked"].includes(publicData.level)||Date.parse(publicData.resetAt)!==Date.parse(publicData.day+"T00:00:00Z")+86400000)throw Error("AI capacity could not be verified.");
        const { day, resetAt, level, usedPercent, chat, voice } = publicData;
        if (usedPercent === undefined && chat === undefined && voice === undefined)
            return { publicOnly: true, day, resetAt, level };
        if (typeof usedPercent !== "number" || !Number.isInteger(usedPercent) || usedPercent < 0 || usedPercent > 100 ||
            typeof chat !== "boolean" || typeof voice !== "boolean" || (voice && !chat) ||
            (level === "blocked") !== !chat || (level === "warning" && usedPercent < 95))
            throw Error("Invalid AI admission status.");
        return { publicOnly: true, day, resetAt, level, usedPercent, chat, voice };
    }
    const data = value as DetailedAICapacity | null;
    if (!data || typeof data !== "object" || data.providerReportedUsage !== false ||
        typeof data.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(data.day) ||
        typeof data.resetAt !== "string" || !Number.isFinite(Date.parse(data.resetAt)) ||
        [data.limitNeurons, data.reservedNeurons, data.baselineNeurons, data.remainingReservationNeurons].some(n => !Number.isSafeInteger(n) || n < 0) ||
        data.limitNeurons > MAX_CONFIGURED_DAILY_NEURONS || data.remainingReservationNeurons !== Math.max(0, data.limitNeurons - data.reservedNeurons - data.baselineNeurons))
        throw Error("AI capacity could not be verified.");
    if (Date.parse(data.resetAt) !== Date.parse(data.day + "T00:00:00Z") + 86_400_000)
        throw Error("AI capacity day could not be verified.");
    if (data.enforcementEnabled !== undefined && typeof data.enforcementEnabled !== "boolean") throw Error("Invalid AI limit status.");
    if (data.enforcementEnabled === false && (typeof data.bypassExpiresAt !== "string" || !Number.isFinite(Date.parse(data.bypassExpiresAt)))) throw Error("Invalid AI limit expiry.");
    return data;
}
export function capacityLevel(value?: AICapacity, now = Date.now()): "unknown" | "available" | "warning" | "blocked" | "bypassed" {
    if (!value || value.day !== new Date(now).toISOString().slice(0, 10)) return "unknown";
    if("publicOnly" in value)return value.level;
    if (value.enforcementEnabled === false && Date.parse(value.bypassExpiresAt ?? "") > now) return "bypassed";
    return budgetAvailability({ ...value, enforcementEnabled: true }).level;
}
export function capacityControls(value?: AICapacity, now = Date.now()) {
    const level = capacityLevel(value, now);
    if (!value || level === "unknown") return { level, usedPercent: undefined, chat: false, voice: false };
    if ("publicOnly" in value) return { level, usedPercent: value.usedPercent,
        chat: value.chat ?? level !== "blocked", voice: value.voice ?? level === "available" };
    return { ...budgetAvailability({ ...value, enforcementEnabled: level !== "bypassed" }), level };
}
export function capacityMessage(value?: AICapacity) {
    const level = capacityLevel(value);
    if (level === "bypassed" && value && "bypassExpiresAt" in value) return `Development mode: the daily AI limit is temporarily off until ${value.bypassExpiresAt}. Usage is still recorded and paid inference may continue. The limit returns automatically at expiry.`;
    if (level === "blocked") return "There is not enough of today’s AI allowance for another reply. Your saved conversation and reviewed actions are still available.";
    if (level === "warning") return "Today's AI assistance is nearing its limit. Keep the remaining conversation brief. Your saved conversation and reviewed actions remain available.";
    if (level === "unknown") return "AI capacity has not been verified. Check capacity before starting another AI conversation. Your saved conversation and reviewed actions are still available.";
    return "AI assistance is available. Capacity is checked before each AI request.";
}
