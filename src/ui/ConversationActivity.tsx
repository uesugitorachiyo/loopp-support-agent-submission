import type { ReactNode } from "react";
import type { ConversationState } from "./conversation-session.ts";

type ActivityProps = {
    state: ConversationState;
    measurements: ReactNode;
    refresh: () => void;
    pending: number;
    onSources?: () => void;
    onReview?: () => void;
};

export function ConversationActivity({state, measurements, refresh, pending, onSources, onReview}: ActivityProps) {
    const latest = state.dentalOperations?.[0];
    const uncertain = state.dentalRecoveryUnavailable || latest && !["succeeded","failed"].includes(latest.status)
        || state.observations?.turns.find(turn=>turn.requestId===state.turns?.at(-1)?.requestId)?.status === "outcome_unknown";
    const bookingResult = latest?.status === "succeeded" ? "Appointment saved"
        : latest?.status === "failed" ? "The last booking attempt did not save an appointment" : undefined;
    return <div className="activity-overview">
        {(bookingResult || uncertain) && <section className="activity-outcome" aria-label="Booking outcome">
            {bookingResult && <strong>{bookingResult}</strong>}
            {uncertain && <><span>Saved status needs checking.</span><button className="text-button" onClick={refresh}>Check saved status</button></>}
        </section>}
        {measurements}
        {(onSources || onReview) && <div className="activity-links">
            {onSources && <button type="button" className="text-button" onClick={onSources}>View cited policies</button>}
            {onReview && <button type="button" className="text-button" onClick={onReview}>{pending ? `Review pending requests (${pending})` : "View review history"}</button>}
        </div>}
    </div>;
}
