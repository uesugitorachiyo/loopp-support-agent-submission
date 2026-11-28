import type { CSSProperties } from "react";
import { capacityControls, type AICapacity } from "./ai-capacity.ts";

export function AllowanceMeter({ value, checking, onRefresh }: {
    value?: AICapacity; checking: boolean; onRefresh: () => void;
}) {
    const { usedPercent, level, voice, chat } = capacityControls(value);
    const resetting = value && level !== "unknown" ? new Intl.DateTimeFormat(undefined, {
        weekday: "short", hour: "numeric", minute: "2-digit"
    }).format(new Date(value.resetAt)) : undefined;
    const notice = level === "unknown" ? checking ? "Checking whether AI is available." : "AI availability could not be checked."
        : level === "bypassed" ? "Development limit temporarily off."
        : !chat ? "AI replies paused. Your draft and history are available."
        : !voice ? (level === "warning" ? "Low allowance. New calls paused. Chat is available." : "New voice calls paused. Chat is available.")
        : level === "warning" ? "Low allowance. AI replies may pause soon." : "";
    const tone = level === "unknown" ? "pending" : !chat ? "paused" : !voice || level === "warning" ? "warning" : "normal";
    return <section id="ai-capacity" className="allowance" data-tone={tone} aria-label="Daily AI allowance">
        <div className="allowance-label"><span>Daily AI allowance</span>
            <span>{usedPercent === undefined ? "—" : usedPercent + "% used"}</span>
        </div>
        <div className="allowance-track" role={usedPercent === undefined ? undefined : "meter"}
            aria-label={usedPercent === undefined ? undefined : "Daily AI allowance used"}
            aria-valuemin={usedPercent === undefined ? undefined : 0}
            aria-valuemax={usedPercent === undefined ? undefined : 100}
            aria-valuenow={usedPercent}
            style={{ "--usage": (usedPercent ?? 0) + "%" } as CSSProperties}><span/></div>
        {notice && <div className="allowance-details">
            <span id="allowance-status" role="status">{notice}
                {resetting && !voice && level !== "bypassed" && <small> Resets {resetting}.</small>}
            </span>
            <button type="button" className="text-button" disabled={checking} onClick={onRefresh}>Check</button>
        </div>}
    </section>;
}
