// Format the dental server's known reply templates for display. The saved
// conversation, spoken text, and booking decisions keep the original text.
const policyLine = /^(?:Your (?:care member|general) plan allows booking from \d{4}-\d{2}-\d{2} through \d{4}-\d{2}-\d{2}, inclusive\.|You can book a routine cleaning up to \d+ calendar days ahead\. Your scheduling window runs from \d{4}-\d{2}-\d{2} through \d{4}-\d{2}-\d{2}, inclusive\.) \[[^\]\n]+\]\(\/api\/policy-sources\/[A-Za-z0-9-]+\/[a-z0-9.-]+#L\d+-L\d+\)/;
const slotLine = /^([A-Za-z]+, [A-Za-z]+ \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M to \d{1,2}:\d{2} [AP]M [A-Z]{2,5}(?:[+-]\d{1,2}(?::\d{2})?)?(?: \([^()]+ at the clinic\))?) with (.+)$/;
const reviewLine = /^For (.+?), I can offer a (\d+-minute routine cleaning) on (.+)\. No appointment is held\. Would you like me to book it\?$/;

function formatSlot(text: string) {
    const slot = slotLine.exec(text);
    return slot ? "**" + slot[1] + "** with " + slot[2] : undefined;
}

function formatOpenings(body: string): string | undefined {
    const opening = /^(?:(.+?) )?(Available cleanings:|Your requested time is unavailable\. Other openings on the same date:) (.+)\. Which option would you like\?(?: You can also ask me to check another time\.)? Nothing has been held\.$/.exec(body);
    if (!opening) return;
    const [, lead, heading, text] = opening;
    const slots = text.split(/\. (?=\d+\. [A-Za-z]+,)/);
    const rows = [];
    for (const [index, slot] of slots.entries()) {
        const marker = (index + 1) + ". ";
        if (!slot.startsWith(marker)) return;
        const formatted = formatSlot(slot.slice(marker.length));
        if (!formatted) return;
        rows.push(marker + formatted);
    }
    const intro = heading.startsWith("Your requested")
        ? "Your requested time is unavailable.\n\n**Other openings on the same date**"
        : "**Available cleanings**";
    return [intro, rows.join("\n"), lead, "**Pick an option or ask me to check another time.**\nNothing has been held."].filter(Boolean).join("\n\n");
}

export function formatDentalReply(text: string): string | undefined {
    const original = text.trim();
    const policy = policyLine.exec(original)?.[0];
    const body = policy ? original.slice(policy.length).trimStart() : original;
    const withPolicy = (formatted: string) => policy ? formatted + "\n\n" + policy : formatted;
    const openings = formatOpenings(body);
    if (openings) return policy ? policy + "\n\n" + openings : openings;

    const review = reviewLine.exec(body);
    if (review) {
        const slot = formatSlot(review[3]);
        if (slot) return withPolicy([
            slot, review[2] + " for " + review[1] + ".",
            "**Would you like me to book it?**\nNo appointment is held."
        ].join("\n\n"));
    }
    const confirmed = /^Your routine cleaning is booked for (.+?)\. Your saved appointment reference is (appointment_[a-z0-9-]+)\.(?: (Your saved cleanings: .+))?$/i.exec(body);
    if (confirmed) {
        const slot = formatSlot(confirmed[1]);
        if (slot) return withPolicy([
            "**Your routine cleaning is booked.**", slot,
            "Booking reference\n`" + confirmed[2] + "`",
            confirmed[3] && (formatDentalReply(confirmed[3]) ?? confirmed[3])
        ].filter(Boolean).join("\n\n"));
    }
    const saved = /^Your saved cleanings: (.+)\.$/.exec(body);
    if (saved) {
        const rows = [];
        for (const entry of saved[1].split("; ")) {
            const match = /^(.*) \((appointment_[a-z0-9-]+)\)$/i.exec(entry);
            const slot = match && formatSlot(match[1]);
            if (!slot || !match) return;
            rows.push("- " + slot + " · `" + match[2] + "`");
        }
        return "**Your saved cleanings**\n\n" + rows.join("\n");
    }
    const proposedDates = /^I can check ([A-Za-z]+, [A-Za-z]+ \d{1,2}) or ([A-Za-z]+, [A-Za-z]+ \d{1,2})\. Which day and time works better\? I can also show openings for both\.$/.exec(body);
    if (proposedDates) return [
        "**I can check either day**", "- " + proposedDates[1] + "\n- " + proposedDates[2],
        "**Which day and time works better?**\nI can also show openings for both."
    ].join("\n\n");
}

export function dentalBookingAction(text: string): "select" | "confirm" | undefined {
    const original = text.trim();
    const policy = policyLine.exec(original)?.[0];
    const body = policy ? original.slice(policy.length).trimStart() : original;
    if (formatOpenings(body)) return "select";
    const review = reviewLine.exec(body);
    if (review && slotLine.test(review[3])) return "confirm";
}
