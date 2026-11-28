import { addDays } from "./domain.ts";
import { normalizeLocalWeekdays } from "../localized-input.ts";

const weekdayNames = "monday tuesday wednesday thursday friday saturday sunday".split(" ");
const weekday = weekdayNames.join("|");
const week = "(?:the )?week after(?: next)?|after (?:the )?next week|next week";
const chooseDays = new RegExp(
    "^(?:either )?((?:next )?)(?:the )*(" + weekday + ") or (" + weekday + ")(?:,? (?:in |of )?(" + week + "))?$"
);
// Drop a standalone rejection and any immediately rejected weekday false start.
const correctionPrefix = new RegExp(
    "^(?:actually,?\\s+)?no[.!?,]+\\s+(?:(?:" + weekday + ")[.!?,]+\\s+no[.!?,]+\\s+)*"
);
const chooseWeek = new RegExp("^(" + week + ")$");
const weekThenDay = new RegExp("^(" + week + ")[, ]+(.+)$");
const dayThenWeek = new RegExp("^(" + weekday + ") (?:of |in )?(" + week + ")(?: at (.+))?$");
const selectDay = new RegExp(
    "^(?:let's (?:go with|do) |i(?:'d| would) (?:prefer|like) )?(" + weekday +
    ")(?:(?: sounds (?:good|better)| works(?: for me)?| it is)|(?: at (.+)))?$"
);
const fillers = /^(?:(?:ah|hmm|um|uh|well|actually|may ?be|perhaps|then|on second thought|how about|what about|i(?:'m| am) (?:thinking|choosing) (?:about |between )?|i (?:can't|cannot) decide between)[, ]+)+/;

function offset(date: string) {
    return (new Date(date + "T12:00:00Z").getUTCDay() + 6) % 7;
}

type WeekdayPreference = { kind: "choices"; dates: string[] } | { kind: "week"; monday: string } |
    { kind: "day"; date: string; time: string };

export function weekdayPreference(text: string, today: string, priorDates: string[], priorWeek?: string, priorDate?: string): WeekdayPreference | undefined {
    const prepared = text.normalize("NFKC").toLowerCase().trim().replace(/[’]/g, "'").replace(correctionPrefix, "");
    const normalized = normalizeLocalWeekdays(prepared, weekdayNames)
        .replace(/[.!?]+\s*/g, " ").replace(/\s+/g, " ").trim();
    const nextMonday = addDays(today, 7 - offset(today));
    const dateOfWeek = (phrase: string) => {
        if (/^(?:the )?week after$/.test(phrase)) {
            const previousDate = priorDate ?? priorDates[0];
            const anchorMonday = priorWeek ?? (previousDate ? addDays(previousDate, -offset(previousDate)) : nextMonday);
            return addDays(anchorMonday, 7);
        }
        return /after/.test(phrase) ? addDays(nextMonday, 7) : nextMonday;
    };
    // Permit a follow-up week in the same message only when the whole message
    // consists of scheduling preferences. Unrelated or out-of-scope clauses
    // stay with the normal boundary classifier.
    const clauses = normalized.split(/,?\s+(?:but|or actually|actually)\s*,?\s*/);
    const first = clauses[0].replace(fillers, "").replace(/^(?:i (?:want|would like) cleaning on|i'd like (?:a )?cleaning on) /, "");
    const days = chooseDays.exec(first);
    const correction = clauses.length === 2 ? chooseWeek.exec(clauses[1].replace(fillers, "")) : null;
    if (days && (clauses.length === 1 || correction)) {
        const [, next, firstDay, secondDay, explicitWeek] = days;
        const monday = correction ? dateOfWeek(correction[1]) : explicitWeek ? dateOfWeek(explicitWeek)
            : next ? nextMonday : priorWeek;
        const dates = [...new Set([firstDay, secondDay])].map(day => {
            const index = weekdayNames.indexOf(day);
            return monday ? addDays(monday, index) : addDays(today, (index - offset(today) + 7) % 7);
        }).sort();
        return {kind:"choices",dates};
    }
    if (clauses.length !== 1) return;
    const weekFirst = weekThenDay.exec(first);
    const dayFirst = dayThenWeek.exec(first);
    const followingDay = weekFirst ? selectDay.exec(weekFirst[2].replace(fillers, "")) : null;
    if (weekFirst && followingDay) {
        const [, day, time = ""] = followingDay;
        return {kind:"day",date:addDays(dateOfWeek(weekFirst[1]),weekdayNames.indexOf(day)),time};
    }
    if (dayFirst) {
        const [, day, explicitWeek, time = ""] = dayFirst;
        return {kind:"day",date:addDays(dateOfWeek(explicitWeek),weekdayNames.indexOf(day)),time};
    }
    const newWeek = chooseWeek.exec(first);
    if (newWeek) {
        const monday = dateOfWeek(newWeek[1]);
        return priorDates.length ? {kind:"choices",dates:priorDates.map(date=>addDays(monday,offset(date))).sort()}
            : {kind:"week",monday};
    }
    if (!priorDates.length && !priorWeek) return;
    // Keep periods in time suffixes, for example "10 a.m.".
    const selection = selectDay.exec(text.normalize("NFKC").toLowerCase().trim()
        .replace(/[’]/g, "'").replace(/[!?]+$/, "").replace(/\.$/, "").replace(fillers, "")) ?? selectDay.exec(first);
    if (!selection) return;
    const index = weekdayNames.indexOf(selection[1]);
    const date = priorDates.find(option=>offset(option)===index) ??
        (priorWeek ? addDays(priorWeek,index) : undefined);
    if (date) return {kind:"day",date,time:selection[2] ?? ""};
}
