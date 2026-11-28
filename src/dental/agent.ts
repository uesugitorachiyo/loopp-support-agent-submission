import {localStamp} from "./domain.ts";
import { verifyProposalConsent, interpretDentalTurn, type Choice, type DentalIntent, type ProposalRef } from "./agent-intent.ts";
import { addDays, clinicOpenOn, DentalError, defaults, validDate } from "./domain.ts";
import type { DentalStore } from "./store.ts";
import { cite, type PolicyChunk } from "../policy/chunks.ts";
import { failureCode, recoveryText, type FailureCode } from "../observability.ts";
import { boundedRead } from "../recovery.ts";
import type { DentalToolName, ToolEvent } from "../workflow/tools.ts";
import { conflictingPolicy, isBookingWindowQuestion, unsupportedPolicy, verifyPolicyAnswer } from "./policy-verification.ts";
import { weekdayPreference } from "./weekday-preferences.ts";
import { localFridayAfterNext, localHesitation, localTimePeriod, normalizeLocalTime } from "../localized-input.ts";
import type { CompletedDentalOffer } from "../conversation.ts";

export type DentalTopic = "booking" | "plan" | "scope" | "privacy";
export type DentalState = {
    choices?: Choice[];
    lastOperation?: string;
    unresolvedOperation?: string;
    lastDate?: string;
    dateOptions?: string[];
    preferredWeek?: string;
    pendingLocalTime?: string;
    policyClarification?: { topic: DentalTopic; question: string };
};
type Input = {
    resolvedIntent?: DentalIntent;
    resolveIntent?: (turn:Parameters<typeof interpretDentalTurn>[1], signal:AbortSignal)=>Promise<DentalIntent>;
    viewerZone?: string;
    availabilityFirst?: boolean;
    trace?:(stage:string,detail:unknown)=>void;
    ai: Ai; store: DentalStore; eventId: string; text: string; today: string; requestId: string;
    history: {role:string; content:string}[]; state: DentalState; signal: AbortSignal;
    previousCompletedReply?: string;
    previousCompletedOffer?: CompletedDentalOffer;
    deepSeek?: boolean;
    assertCurrent: () => void;
    retrieve: (query: string, plan:"care_member"|"general", topic:DentalTopic) => Promise<PolicyChunk[]>;
    publish: (event:ToolEvent) => void;
    registered: (operationId:string) => void;
    save: (data:{state:DentalState; sources:PolicyChunk[]; proposal?:ProposalRef; failure?:FailureCode}) => void;
};

const bookingOfferPrompt = "No appointment is held. Would you like me to book it?";

function formatSlot(slot: {starts_at_local:string; ends_at_local?:string; pair_id:string}, tz=defaults.clinic.timezone) {
    const date = new Intl.DateTimeFormat("en-US",{timeZone:tz,weekday:"long",month:"long",day:"numeric",year:"numeric"});
    const time = new Intl.DateTimeFormat("en-US",{timeZone:tz,hour:"numeric",minute:"2-digit"});
    const end = new Intl.DateTimeFormat("en-US",{timeZone:tz,hour:"numeric",minute:"2-digit",timeZoneName:"short"});
    const pair = defaults.resource_pairs.find(item=>item.pair_id === slot.pair_id);
    const start = new Date(slot.starts_at_local);
    const range = slot.ends_at_local ? time.format(start) + " to " + end.format(new Date(slot.ends_at_local)) : end.format(start);
    const clinic = tz===defaults.clinic.timezone ? "" : " ("+new Intl.DateTimeFormat("en-US",{timeZone:defaults.clinic.timezone,month:"short",day:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"}).format(start)+" at the clinic)";
    return `${date.format(start)}, ${range}${clinic} with ${pair?.hygienist_label ?? slot.pair_id} (${pair?.chair_label ?? slot.pair_id})`;
}
const englishHours = "one two three four five six seven eight nine ten eleven twelve".split(" ");
const timeWithPeriod = new RegExp("^(1[0-2]|[1-9]|" + englishHours.join("|") +
    ")(?::([0-5]\\d))?\\s*(a[.,]?\\s*m\\.?|p[.,]?\\s*m\\.?|in the morning|in the afternoon|in the evening)$");

function standaloneTime(text: string): { clock: string; needsPeriod?: true } | undefined {
    const value = normalizeLocalTime(text.normalize("NFKC").trim().toLowerCase());
    if (value === "noon") return {clock:"12:00"};
    if (value === "midnight") return {clock:"00:00"};
    if (/^(?:[1-9]|1[0-2])(?::[0-5]\d)?$/.test(value)) return {clock:value,needsPeriod:true};
    const match = timeWithPeriod.exec(value);
    if (!match) return;
    const [, hour, minute = "00", period] = match;
    const number = Number(hour) || englishHours.indexOf(hour) + 1;
    const hours = number % 12 + (/^p|afternoon|evening/.test(period) ? 12 : 0);
    return {clock:String(hours).padStart(2, "0") + ":" + minute};
}

function fridayAfterNext(text: string, today: string) {
    const normalized = text.normalize("NFKC").trim();
    const match = /^friday (?:of )?the week after next\b(?:\s+at\b)?\s*(.*)$/iu.exec(normalized) ?? localFridayAfterNext(normalized);
    if (!match) return;
    const weekday = new Date(today + "T12:00:00Z").getUTCDay() || 7;
    const daysToNextMonday = 8 - weekday;
    return {date: addDays(today, daysToNextMonday + 7 + 4), time: match[1].trim(), relative: true};
}

const monthNames = "january february march april may june july august september october november december".split(" ");
const calendarOrdinals = ("first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth " +
    "thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth").split(" ");
const calendarCardinals = ("one two three four five six seven eight nine ten eleven twelve thirteen fourteen " +
    "fifteen sixteen seventeen eighteen nineteen twenty").split(" ");
const spokenCalendarDays = [...calendarOrdinals, ...calendarCardinals,
    ...["twenty", "thirty"].flatMap((tens, i) =>
        [...calendarOrdinals.slice(0, i ? 1 : 9), ...calendarCardinals.slice(0, i ? 1 : 9)]
            .map(unit => tens + "[- ]" + unit)), "thirtieth", "thirty"]
    .sort((a,b) => b.length - a.length).join("|");
const calendarDay = new RegExp("^([a-z]{3,9})\\.?\\s+(\\d{1,2}(?:st|nd|rd|th)?|" + spokenCalendarDays +
    ")(?:,?\\s+(\\d{4}))?(?:(?:\\s*,\\s*|\\s+)(?:at\\s+)?(.+))?$");
const spokenCalendarRequest = /^(?:(?:can|could) (?:you|we) (?:also )?check\s+|(?:i (?:want|would like) to |i'd like to )(?:book|make|schedule) (?:an? |my )?appointment (?:for (?:my |a )?(?:routine |dental )?(?:clean\.\.\. )?cleaning )?on\s+)/;

function calendarDayNumber(day: string) {
    if (/^\d/.test(day)) return Number.parseInt(day, 10);
    if (day === "thirtieth" || day === "thirty") return 30;
    const [first, unit] = day.split(/[- ]/);
    const tens = unit ? (first === "twenty" ? 20 : 30) : 0;
    const word = unit ?? first;
    return tens + Math.max(calendarOrdinals.indexOf(word), calendarCardinals.indexOf(word)) + 1;
}

function exactTimeChoices(text: string): string[] | undefined {
    const parts = text.split(/\s+or\s+(?:at\s+)?/);
    if (parts.length < 2 || parts.length > 3) return;
    const times = parts.map(part => standaloneTime(part));
    if (times.every(time => time && !time.needsPeriod)) return [...new Set(times.map(time => time!.clock))];
}
const weekdays = "monday tuesday wednesday thursday friday saturday sunday".split(" ");
const dayNames = weekdays.join("|");
const correctedWeekday = new RegExp("^(?:no[, ]+)?not (?:" + dayNames + ")[, ]+(?:but )?(?=(?:next )?(?:" + dayNames + ")\\b)");
const namedWeekday = new RegExp("^(next )?(" + dayNames + "|mon)\\b(?:,?\\s+(?:at\\s+)?(.+))?$");

function explicitCleaningDate(text: string, today: string, schedulingContext: boolean) {
    const normalized = text.normalize("NFKC").trim().toLowerCase().replace(/[.!?]+$/, "")
        .replace(/^(?:(?:oh|okay|uh|um|hmm|well|maybe|perhaps|actually)[., ]+)+/, "")
        .replace(/^i wanna\b/, "i want to")
        .replace(/(?:,\s*|\s+)please$/, "");
    const request = normalized.replace(/^(?:ok(?:ay)?[,.]?\s+)?(?:(?:i (?:want|would like) to |i['’]d like to |(?:can|could) (?:i|we|you) )?(?:schedule|book|check (?:openings|availability) for) |i (?:want|would like) |i['’]d like )(?:a |my )?(?:routine )?(?:cleaning|clean up)(?: on)?\s+/, "");
    const relativeDay = /^(?:(?:(the day after) )?(?:tomorrow|tormorrow|tommorow|tommorrow)|in two days)(?: (?:at )?(.+))?$/.exec(request);
    if (relativeDay) {
        const offset = relativeDay[1] || request.startsWith("in two days") ? 2 : 1;
        return {date:addDays(today,offset),time:relativeDay[2] ?? "",relative:true};
    }
    const relativeFriday = fridayAfterNext(request, today);
    if (relativeFriday) return relativeFriday;
    const corrected = request.replace(correctedWeekday, "").replace(/^i said /, "");
    const match = namedWeekday.exec(corrected);
    if (match && (match[1] || corrected !== request || schedulingContext || request !== normalized)) {
        const [, next, name, time = ""] = match;
        const current = (new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7;
        const requested = weekdays.indexOf(name === "mon" ? "monday" : name);
        if (next || corrected !== request || current !== requested)
            return {date:addDays(today, next ? 7 - current + requested : ((requested - current + 7) % 7 || 7)),
                time,relative:true,namedWeekday:true};
    }
    const shortBooking = !spokenCalendarRequest.test(request) && /^(?:please |let['’]s |i (?:want|would like) to |i['’]d like to )?(?:book|schedule) (?:for |on )?/.exec(request);
    let calendarRequest = shortBooking ? request.slice(shortBooking[0].length) : request;
    const availabilityQuestion = /^do you have (?:an? |any )?(?:openings?|availability)(?: on| for)?\s+/.exec(calendarRequest);
    if (availabilityQuestion) calendarRequest = calendarRequest.slice(availabilityQuestion[0].length);
    const timeFirst = shortBooking && /^(.+?) on (.+)$/.exec(calendarRequest);
    if (timeFirst && standaloneTime(timeFirst[1])) calendarRequest = timeFirst[2] + " at " + timeFirst[1];
    const spokenRequest = spokenCalendarRequest.exec(calendarRequest);
    if (spokenRequest) calendarRequest = calendarRequest.slice(spokenRequest[0].length);
    const spokenRestatement = /^(?:(?:no[., ]+)+(?:the\s+)*|(?:i (?:said|set)\s+)+|(?:i\s+)*(?:i want\s+)+to make (?:an? )?appointment on\s+)/.exec(calendarRequest);
    const calendar = calendarDay.exec(spokenRestatement ? calendarRequest.slice(spokenRestatement[0].length) : calendarRequest);
    if (!calendar) return;
    const [, month, day, year = today.slice(0,4), time = ""] = calendar;
    if ((shortBooking || spokenRequest || availabilityQuestion) && time && !standaloneTime(time) && !exactTimeChoices(time)) return;
    const index = monthNames.findIndex(name => month === name || month === name.slice(0,3));
    if (index < 0) return;
    const date = year + "-" + String(index + 1).padStart(2, "0") + "-" + String(calendarDayNumber(day)).padStart(2, "0");
    if (validDate(date)) return {date,time,relative:false,spokenRestatement:!!spokenRestatement,shortBooking:!!shortBooking || !!spokenRequest || !!availabilityQuestion || !!spokenRestatement};
}

// Keep the two requests together, but parse the scheduling clause on its own.
// Matching whole clauses avoids treating coverage, cancellation or a negation as a booking request.
function planAndCleaningRequest(text: string, today: string) {
    const clauses = text.trim().replace(/[?.!]+$/, "").split(/[?!]\s+|\.\s+(?=(?:first|before|can|could|what|how|tell)\b)|[,;]\s*(?=(?:but\s+)?(?:first|before booking)\b)/i);
    if (clauses.length !== 2) return;
    for (const index of [0, 1]) {
        const question = clauses[index].trim().replace(/^(?:but\s+)?(?:before booking|first)[,\s]+/i, "");
        if (!isBookingWindowQuestion(question) &&
            !/^(?:(?:please )?(?:tell me|explain) what my (?:plan|membership) (?:allows|lets me book)|what does my (?:plan|membership) (?:allow|let me book)|what(?:'s| is) my booking window)$/i.test(question)) continue;
        const schedule = clauses[1-index].trim().toLowerCase()
            .replace(/^(?:(?:can|could) you (?:help me )?|please )/, "")
            .replace(/^(?:also )?check\s+/, "")
            .replace(/^(?:(?:book|schedule) (?:my|a)|pencil me in for (?:my|a)) (?:routine )?cleaning\s+/, "");
        let dated = explicitCleaningDate(schedule, today, false);
        if (!dated && schedule.startsWith("at ")) {
            // Both the clock and the day can be several words long.
            const words = schedule.slice(3).split(/\s+/);
            for (let split = 1; split < words.length; split++) {
                const clock = words.slice(0, split).join(" ");
                if (!standaloneTime(clock)) continue;
                const day = words.slice(split).join(" ").replace(/^on /, "");
                const parsed = explicitCleaningDate(day, today, false);
                if (parsed && !parsed.time) { dated = {...parsed,time:clock}; break; }
            }
        }
        if (!dated) continue;
        const time = standaloneTime(dated.time);
        if (time) return {question, date:dated.date, time};
    }
}

const calendarDateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", weekday: "long", month: "long", day: "numeric"
});
const labelDate = (date: string) => calendarDateLabel.format(new Date(date + "T12:00:00Z"));
const askDateChoice = (dates: string[]) =>
    "I can check " + dates.map(labelDate).join(" or ") + ". Which day and time works better? I can also show openings for both.";
const askDayInWeek = (monday: string) => "Which day works for you in the week of " + labelDate(monday) + "?";
const nextWeekCleaningSearch = /^(?:(?:can|could) you (?:find(?: me)?|check for|look for)|i(?:'d like| want)) (?:a )?(?:routine )?cleaning next week$/;
const savedAppointmentLookup = /^(?:(?:which|what) appointments? do i have|when is my (?:next |saved |booked )?(?:appointment|cleaning)|what is my appointment (?:time|date)|what (?:time|date) (?:is|was) my (?:next |saved |booked )?(?:appointment|cleaning)(?: scheduled for)?|(?:(?:can|could) you |please )?(?:find|check|look up|show(?: me)?) my (?:next |saved |booked )?(?:appointments?|(?:routine )?cleanings?|booking))$/;
const otherOpenings = /^(?:(?:do you have|are there|can you (?:check|show me)) )?(?:(?:any|some) )?other (?:openings|times)(?: (?:that|the same) day)?$/;
const alreadyBookedRequest = /\b(?:openings?|availability|available (?:slots?|times?)|(?:book|schedule|reschedule|move|change|cancel) (?:it|that|(?:a |another |my |the )?(?:routine )?(?:cleaning|appointment))|option [1-9])\b/i;
const verifySavedBooking = /^(?:are you sure(?: (?:it(?:'s| is) (?:booked|saved)|you booked it))?|is (?:it|my (?:appointment|booking|cleaning)) (?:really )?(?:booked|saved|confirmed)|did you (?:actually )?book it|look it up)$/;
const shortConsent = /^(?:(?:yes|yeah)(?:[,.]?\s+(?:please(?: book it)?|(?:and )?book ?it))?|book ?it|please,?\s+yes)[.!]?$/i;
const openingsPrompt = "Which option would you like? You can also ask me to check another time. Nothing has been held.";
export const openingList = (choices: Choice[],zone=defaults.clinic.timezone) => choices.map((choice,i)=>(i+1)+". "+formatSlot(choice,zone)).join(". ") + ". " + openingsPrompt;
const previousOpeningsPrompt = "Which option would you like? Nothing has been held.";
const unsureAboutChoice = /^(?:(?:hmm|um|well)[, ]+)*(?:maybe(?: (?:this|that)(?: one)?| later)?|perhaps(?: (?:this|that)(?: one)?)?|i(?:'m| am) not sure(?: yet)?|i might (?:pick|go with) (?:this|that)(?: one)?|let me think(?: about it)?|i(?:'m| am) still deciding)$/;

function separateNewCleaningSearch(text: string): string | undefined {
    // Split only explicit independent requests. Linked requests such as "move it
    // to the next opening" still go through the normal boundary classifier.
    const change = /^(?:could you |can you |please )?(?:move|change|reschedule|cancel) my (?:already[- ]booked|saved|confirmed|existing) (?:routine cleaning|cleaning|appointment)\b[^?!;]*?,?\s+and\s+separately\s+/i;
    const remaining = text.trim().replace(change, "");
    if (remaining === text.trim()) return;
    if (/^(?:tell me what openings you have|tell me what times are available|check availability|look for openings) for a new (?:routine )?cleaning\b/i.test(remaining)) return remaining;
}
const scope = "I can check availability and booking rules, or book and look up routine cleanings for the signed-in patient.";
const boundaryReplies = {
    appointment_change: "I can't change or cancel a saved appointment here. Please contact reception for that change.",
    other_patient: "I can't access another patient's records or make an appointment for them. Please contact reception.",
    treatment: "I can't assess symptoms or advise on treatment here. Please contact the clinic.",
    insurance_payment: "I can't check insurance coverage or take payments here. Please contact reception.",
    other_service: "This assistant can schedule routine cleanings only. Please contact reception for other services.",
    unrelated: "That question is outside the clinic scheduling assistant's scope."
};
const currentRuleIssues = new Set(["CONTRACT_STATE_UNRESOLVED","ACCOUNT_DATA_UNAVAILABLE","SERVICE_ELIGIBILITY_UNCONFIRMED","POLICY_EVIDENCE_INSUFFICIENT","POLICY_VERSION_MISMATCH"]);
const knownErrors:Record<string,string> = {
    SLOT_UNAVAILABLE:"That opening is no longer available. Please choose another time so I can check again.",
    ACCOUNT_CHANGED:"Your membership terms changed. I need to check the new window and prepare a fresh proposal.",
    RULES_CHANGED:"The booking rules changed. I need to retrieve the current rules and prepare a new proposal.",
    PATIENT_NOT_ELIGIBLE:"The clinic record does not confirm eligibility for this service. Reception can review it.",
    DATE_OUTSIDE_WINDOW:"Those dates fall outside your current window. Please choose an allowed date.",
    INVALID_ARGUMENT:"I could not use that date or time range. Which date and time would you prefer?",
    PATIENT_OVERLAP:"You already have an appointment during that time. Please choose a different time.",
    PROPOSAL_STALE:"That proposal has changed. Please review the latest date and time.",
    CONFIRMATION_STALE:"That confirmation is no longer current. Please review the latest proposal.",
    FORBIDDEN_OR_NOT_FOUND:"I can only look up records for the signed-in demo patient.",
};

export async function* dentalConversation(input: Input): AsyncGenerator<string> {
    const {store, text, eventId, requestId} = input;
    const zone=input.viewerZone ?? defaults.clinic.timezone;
    const clinicTime=zone===defaults.clinic.timezone;
    const zoneLabel=clinicTime ? "Eastern time" : zone.replaceAll("_"," ")+" time";
    const questions = {date:"Which calendar date works for your cleaning?",time:"What time or time range works for you, in "+zoneLabel+"?",choice:"Which of the listed options would you like?",request:"Would you like to check cleaning times, review your booking window, or look up your saved appointment?"};
    const openingHoursReply = "That time is outside the clinic's opening hours. " + questions.time;
    const timeContext = (date?: string) => date ? "For " + date + ", in "+zoneLabel+"." : "Please use "+zoneLabel+".";
    const ambiguousTimeReply = (date?: string) => "Did you mean AM or PM? " + timeContext(date);
    const datedOpeningHoursReply = (date: string) => openingHoursReply + " I kept " + date + " as your requested date.";
    const confirmDateAndAskTime = (date: string) =>
        "Do you mean " + labelDate(date) + "? " + questions.time;
    const askTimeForDate = (date: string) =>
        "What time or time range works for you on " + labelDate(date) + ", in "+zoneLabel+"?";
    const slotText=(slot:Parameters<typeof formatSlot>[0])=>formatSlot(slot,zone);
    const list=(choices:Choice[])=>openingList(choices,zone);
    const userDay=(slot?:{starts_at_local:string}|null)=>slot ? localStamp(new Date(slot.starts_at_local),zone).slice(0,10) : undefined;
    const searchSlots = (query:Parameters<DentalStore["search"]>[0]) => {
        input.trace?.("availability query",query);
        return store.search(clinicTime ? query : {...query,viewerZone:zone});
    };
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(20000)]);
    const guard = () => { signal.throwIfAborted(); input.assertCurrent(); };
    const chainId = crypto.randomUUID();
    const sources:PolicyChunk[] = [];
    const state = {...input.state};
    const existingBookingReply=(booking:{starts_at_local:string;ends_at_local:string;pair_id:string;appointment_id:string})=>
        `You already have a routine cleaning on ${slotText(booking)}. Your appointment reference is ${booking.appointment_id}. Please contact reception to change or cancel it.`;
    let activeRules: ReturnType<DentalStore["activeRules"]> | undefined;
    const rulesForTurn = () => activeRules ??= boundedRead(() => store.activeRules(), signal);
    async function closedDayReply(date: string) {
        if(!clinicTime)return;
        const {calendar} = await rulesForTurn();
        guard();
        if (clinicOpenOn(date, calendar)) return;
        state.choices = [];
        state.dateOptions = undefined;
        state.preferredWeek = undefined;
        state.pendingLocalTime = undefined;
        state.lastDate = undefined;
        const closed = "The clinic is closed on " + labelDate(date) + ".";
        for (let offset=1; offset<=31; offset++) {
            const next = addDays(date, offset);
            if (!clinicOpenOn(next, calendar)) continue;
            state.lastDate = next;
            return closed + " The next clinic day is " + labelDate(next) + ". " + askTimeForDate(next);
        }
        return closed + " Which other date should I check?";
    }
    let presentation:ProposalRef|undefined;
    let failure:FailureCode|undefined;
    let operationId:string|undefined;

    async function tool<T>(name:DentalToolName, action:()=>Promise<T>, summarize:(value:T)=>ToolEvent["summary"] = ()=>({}), invokedBy:ToolEvent["invokedBy"]="orchestrator") {
        guard();
        const invocationId = crypto.randomUUID(), start = performance.now();
        function emit(phase:ToolEvent["phase"], summary:ToolEvent["summary"]) {
            try { input.publish({type:"tool_event",name,requestId,chainId,invocationId,phase,summary,at:Date.now(),elapsedMs:performance.now()-start,invokedBy}); }
            catch { /* Delivery cannot change a durable booking. */ }
        }
        emit("start",{});
        let result:T;
        try {
            result = await boundedRead(async ()=>action(),signal);
        } catch(error) {
            const code=error instanceof DentalError ? error.code : name==="confirm_booking" ? "OUTCOME_UNKNOWN" : failureCode(error);
            emit(input.signal.aborted?"cancelled":"failed",{code});
            throw error;
        }
        emit("completed",summarize(result));
        guard();
        return result;
    }
    async function bookingPolicy(query: string, plan: "care_member" | "general") {
        return tool("retrieve_policy", async () => {
            const passages = await input.retrieve(query, plan, "booking");
            if (!passages.length) throw new DentalError("POLICY_EVIDENCE_INSUFFICIENT");
            // Retrieval requires all current booking sections; the store revalidates
            // their exact release and scope before preparing or committing an effect.
            sources.push(...passages);
            return passages;
        }, passages => ({ chunks: passages.length, assessment: "SUPPORTED", verificationStatus: "passed" }));
    }
    async function ticket(reason:string, relatedOperation:string|null=null) {
        const result = await tool("create_escalation_ticket",()=>store.escalate(reason,eventId,relatedOperation),r=>({status:r.status}));
        return `I saved mock staff-review ticket ${result.ticket_id}. Its status is pending review; no staff member has responded.`;
    }
    async function lookup(id:string, escalateUnresolved=false) {
        let result:Awaited<ReturnType<DentalStore["status"]>>|undefined;
        try { result = await tool("get_operation_status",()=>store.status(id),r=>({status:r.status})); }
        catch(error) {
            if(input.signal.aborted || (error instanceof DentalError && error.code==="FORBIDDEN_OR_NOT_FOUND")) throw error;
        }
        if(result?.status==="succeeded" || result?.status==="failed") state.unresolvedOperation=undefined;
        if(result?.status==="succeeded" && result.appointment_id && result.appointment_summary)
            return `Your routine cleaning is booked for ${slotText(result.appointment_summary)}. Your saved appointment reference is ${result.appointment_id}.`;
        if(result?.status==="failed" && result.error_code==="SLOT_UNAVAILABLE" && result.unavailable_start) {
            const start = new Intl.DateTimeFormat("en-US",{
                timeZone:zone,month:"long",day:"numeric",hour:"numeric",minute:"2-digit",timeZoneName:"short"
            }).format(new Date(result.unavailable_start));
            return `I tried to book ${start}, but that opening is no longer available. This confirmation didn't add an appointment in this conversation. What other time should I check?`;
        }
        if(result?.status==="failed") return "The booking attempt failed. No appointment was saved by that attempt. Please request a fresh availability check.";
        failure="outcome_unknown";
        state.unresolvedOperation=id;
        if(escalateUnresolved) {
            try { return "The original booking result is still unverified. "+await ticket("OPERATION_OUTCOME_UNKNOWN",id); }
            catch {return "The original booking result is still unverified, and I could not verify a saved staff-review ticket. Please ask me to check again or contact reception.";}
        }
        return "The booking result is still unverified. I have kept the original operation reference for lookup; please ask me to check its status.";
    }
    try {
        guard();
        let recent:Awaited<ReturnType<DentalStore["recentOperations"]>>;
        try { recent=await store.recentOperations(); }
        catch(error) {
            if(!state.lastOperation) throw error;
            yield await lookup(state.lastOperation,true);return;
        }
        if(recent.length) state.lastOperation=recent[0].operation_id;
        let savedAppointment: Awaited<ReturnType<DentalStore["status"]>>["appointment_summary"] = null;
        if(state.lastOperation) {
            let unresolved=state.unresolvedOperation===state.lastOperation || recent[0]?.status==="in_progress" || recent[0]?.status==="unknown";
            if(!unresolved) {
                // A terminal flag alone is insufficient if its linked appointment cannot be read.
                try {
                    const saved=await store.status(state.lastOperation);
                    unresolved=saved.status==="unknown" || saved.status==="in_progress";
                    if(saved.status==="succeeded" && saved.appointment_id) savedAppointment=saved.appointment_summary;
                } catch { unresolved=true; }
            }
            if(unresolved) { yield await lookup(state.lastOperation,true);return; }
        }
        const proposal = await store.currentProposal();
        let fixedTimeSearch: DentalIntent | undefined;
        let comparisonDates: string[] | undefined;
        // A pause can split a spoken week and weekday into adjacent final
        // transcripts before the first reply is finished and saves its context.
        const previousInput = input.history.at(-1);
        const unfinishedWeek = previousInput?.role === "user"
            ? weekdayPreference(previousInput.content, input.today, [])
            : undefined;
        const weekFromInput = unfinishedWeek?.kind === "week" ? unfinishedWeek.monday : undefined;
        const priorDates = weekFromInput ? [] : state.dateOptions ?? [];
        const priorWeek = weekFromInput ?? state.preferredWeek;
        const preference = text.normalize("NFKC").trim().toLowerCase().replace(/[’]/g, "'").replace(/[.!?]+$/, "");
        const amendment = /^(?:actually,?\s+)?(?:(?:could|can) you check|how about|make it|i (?:actually )?(?:(?:could|can|would) (?:take|do|prefer)|(?:want|would like))) (.+) instead$/.exec(preference);
        const timeChange = /^(?:actually,?\s+)?(?:(?:(?:change|it changed) (?:that|it) to|make it) (.+)|(.+?) would work better)$/.exec(preference);
        const spokenCorrection = /^(?:(?:oh[, ]+)?actually[, ]+|(?:no[., ]+)*i want (?:the )?)(.+?)(?: on the same day)?$/.exec(preference);
        const amendedTime = standaloneTime(amendment?.[1] ?? timeChange?.[1] ?? timeChange?.[2] ?? spokenCorrection?.[1] ?? "");
        const existingDemoBooking = await store.currentDemoBooking?.();
        if (existingDemoBooking && !isBookingWindowQuestion(text) && !savedAppointmentLookup.test(preference) &&
            (alreadyBookedRequest.test(preference) || shortConsent.test(text.trim()) || amendedTime)) {
            if (proposal) await store.invalidate(eventId);
            state.choices=[];
            yield existingBookingReply(existingDemoBooking);
            return;
        }
        if (savedAppointment && !proposal && verifySavedBooking.test(preference)) {
            yield await lookup(state.lastOperation!);
            return;
        }
        if (savedAppointment && !proposal && !state.choices?.length && !priorWeek && !priorDates.length) {
            const changeTime = /^(?:(?:(?:i (?:want|would like) to|i'd like to|can you|could you|please) )?(?:switch to|make it|(?:change|move|reschedule) it to) (.+?)(?: instead)?|(?:i want|i would like|i'd like) (.+) instead)$/.exec(preference);
            if (amendedTime || (changeTime && standaloneTime(changeTime[1] ?? changeTime[2]))) {
                yield boundaryReplies.appointment_change + " Your saved appointment is unchanged.";
                return;
            }
        }
        const timePreference = preference.replace(/^actually,?\s+/, "")
            .replace(/^(?:(?:how|what) about |(?:could|can) you (?:do|check) |at )/, "")
            .replace(/ (?:instead|please)$/, "");
        const weekday = weekdayPreference(text, input.today, priorDates, priorWeek, state.lastDate);
        if (weekday?.kind === "choices" || weekday?.kind === "week") {
            if (proposal) await store.invalidate(eventId);
            state.lastDate = undefined;
            state.pendingLocalTime = undefined;
            state.choices = [];
            state.policyClarification = undefined;
            state.dateOptions = weekday.kind === "choices" ? weekday.dates : undefined;
            state.preferredWeek = weekday.kind === "week" ? weekday.monday : undefined;
            yield weekday.kind === "choices" ? askDateChoice(weekday.dates) : askDayInWeek(weekday.monday);
            return;
        }
        if ((proposal || priorDates.length || state.choices?.length) && (unsureAboutChoice.test(preference) || localHesitation(preference))) {
            if (proposal?.presented) {
                presentation=proposal;
                yield `Take your time. I haven't booked anything. The current offer is ${slotText(proposal)}. ${bookingOfferPrompt}`;
                return;
            }
            if (proposal) await store.invalidate(eventId);
            yield priorDates.length && !state.choices?.length ? askDateChoice(priorDates)
                : "Take your time. Which date or time works for you? I haven't booked anything.";
            return;
        }
        if (priorDates.length && /^(?:both(?: days)?|(?:please )?(?:check|show(?: me)?) both(?: days)?|either(?: day)? (?:is fine|works))$/.test(preference)) {
            comparisonDates = priorDates;
            fixedTimeSearch = {intent:"search"};
            if (proposal) await store.invalidate(eventId);
        }
        const selectedDay = weekday?.kind === "day" && (!weekday.time || standaloneTime(weekday.time)) ? weekday : undefined;
        if (!comparisonDates && !selectedDay && priorDates.length &&
            (standaloneTime(timePreference) || /^(?:yes|okay|ok|sure)$/.test(preference)) && !proposal) {
            yield askDateChoice(priorDates);
            return;
        }
        if (selectedDay) {
            if (proposal) await store.invalidate(eventId);
            state.lastDate = selectedDay.date;
            state.dateOptions = undefined;
            state.preferredWeek = undefined;
            state.choices = [];
        }
        const priorDate = state.lastDate;
        const reply = input.previousCompletedReply;
        const combined = planAndCleaningRequest(text, input.today);
        if (combined) fixedTimeSearch = {intent:"search",dateFrom:combined.date,notBefore:combined.time.clock,notAfter:combined.time.clock};
        const changeDate = /^(?:actually,?\s+)?(?:(?:could|can) we do|(?:change|move) (?:it|that) to) (.+?)(?: instead)?$/.exec(preference);
        if (savedAppointment && !proposal && changeDate && !state.choices?.length && !priorWeek && !priorDates.length) {
            yield boundaryReplies.appointment_change + " Your saved appointment is unchanged.";
            return;
        }
        const restatedDate = previousInput?.role === "assistant" &&
            (previousInput.content === questions.request || previousInput.content.trimEnd().endsWith(bookingOfferPrompt))
            ? /^(?:what[?!.]?\s+)?i (?:just )?said\s+(.+)$/i.exec(preference)?.[1] : undefined;
        const repetitionComplaint = /^(?:you(?:'re| are) (?:just )?repeating(?: yourself)?|you keep repeating(?: yourself)?|you keep (?:saying|asking) the same (?:thing|question))$/.test(preference);
        let retryText:string|undefined;
        if (repetitionComplaint) {
            const priorUser = input.history.at(-2);
            if (previousInput?.role==="assistant" && priorUser?.role==="user" && !existingDemoBooking && !savedAppointment) {
                const dated=explicitCleaningDate(priorUser.content,input.today,true);
                const time=dated && standaloneTime(dated.time);
                if (time && !time.needsPeriod) retryText=priorUser.content;
            }
            if (!retryText) {
                yield "I heard that I repeated myself. Which appointment date and start time should I check?";
                return;
            }
        }
        const explicitDate = selectedDay || combined ? undefined : explicitCleaningDate(retryText ?? changeDate?.[1] ?? restatedDate ?? text, input.today,
            !!proposal || !!state.choices?.length || !!priorDate || reply === questions.date || reply === questions.time);
        const comparisonTimes = explicitDate?.time ? exactTimeChoices(explicitDate.time) : undefined;
        if (explicitDate && /\w\s*\.{2,}\s*\w/.test(explicitDate.time)) {
            if (proposal) await store.invalidate(eventId);
            state.lastDate=explicitDate.date;
            state.choices=[];state.dateOptions=undefined;state.preferredWeek=undefined;
            yield askTimeForDate(explicitDate.date);
            return;
        }
        const replacesProposedDay = !!explicitDate && (!!retryText || !!changeDate || !!restatedDate || "namedWeekday" in explicitDate || ("shortBooking" in explicitDate && explicitDate.shortBooking) || !!standaloneTime(explicitDate.time)) &&
            (!explicitDate.time || !!standaloneTime(explicitDate.time) || !!comparisonTimes);
        if (proposal && replacesProposedDay) await store.invalidate(eventId);
        if (explicitDate && comparisonTimes) fixedTimeSearch = {intent:"search", dateFrom:explicitDate.date};
        if (!proposal || selectedDay || replacesProposedDay) {
            const askingForDatedTime = !!priorDate && (reply === confirmDateAndAskTime(priorDate) ||
                reply?.endsWith(askTimeForDate(priorDate)));
            const listedDays = new Set(state.choices?.map(choice=>userDay(choice)!));
            const afterOpenings = reply?.trimEnd().endsWith(openingsPrompt) || reply?.trimEnd().endsWith(previousOpeningsPrompt);
            if (!selectedDay && afterOpenings && listedDays.size > 1 && standaloneTime(timePreference)) {
                state.dateOptions = [...listedDays];
                yield "Which day should I check for that time?";
                return;
            }
            const listedDate = afterOpenings && listedDays.size === 1 ? listedDays.values().next().value : undefined;
            const dated = selectedDay ?? explicitDate;
            if (dated && (!dated.time || standaloneTime(dated.time))) {
                const closed = await closedDayReply(dated.date);
                if (closed) { yield closed; return; }
            }
            const date = dated?.date ?? (priorDate &&
                (askingForDatedTime || reply === ambiguousTimeReply(priorDate) || reply === datedOpeningHoursReply(priorDate)) ? priorDate : listedDate);
            const askedForOpenings = /\bcheck (?:openings|availability)\b/.test(preference);
            if (dated && !dated.time && (selectedDay || "relative" in dated && dated.relative && !askedForOpenings)) {
                state.lastDate = dated.date;
                state.pendingLocalTime = undefined;
                state.choices = [];
                state.policyClarification = undefined;
                state.dateOptions = undefined;
                state.preferredWeek = undefined;
                yield selectedDay ? askTimeForDate(dated.date) : confirmDateAndAskTime(dated.date);
                return;
            }
            if (askingForDatedTime && !dated && /^(?:yes(?:,? (?:that(?:'s| is) right|please))?|correct|that's right)$/.test(preference)) {
                yield askTimeForDate(priorDate);
                return;
            }
            if (askingForDatedTime && !dated && /^(?:no|nope|not that day)$/.test(preference)) {
                state.lastDate = undefined;
                yield questions.date;
                return;
            }
            const waitingForTime = !!dated || !!date || reply === questions.time || reply === openingHoursReply ||
                reply === ambiguousTimeReply();
            const periodReply = text.normalize("NFKC").trim().toLowerCase().replace(/[.\s]/g, "");
            const period = periodReply === "am" || periodReply === "pm" ? periodReply : localTimePeriod(periodReply);
            const clockInput = period && state.pendingLocalTime && reply === ambiguousTimeReply(priorDate)
                ? state.pendingLocalTime + period : dated?.time ?? timePreference;
            const time = waitingForTime ? standaloneTime(clockInput.trim().replace(/^at\s+/i, "")) : undefined;
            if (dated && !dated.time) fixedTimeSearch = {intent:"search",dateFrom:dated.date};
            if (date && askingForDatedTime && /^(?:any\s*time(?: is fine| works)?|whatever is available|what(?:'s| is) available)$/.test(preference))
                fixedTimeSearch = {intent:"search",dateFrom:date};
            if (time?.needsPeriod) {
                state.lastDate = date;
                state.pendingLocalTime = time.clock;
                state.choices = [];
                state.policyClarification = undefined;
                yield ambiguousTimeReply(date);
                return;
            }
            if (time) {
                const rules = await rulesForTurn();
                guard();
                state.pendingLocalTime = undefined;
                if (clinicTime && !rules.calendar.local_open_intervals.some(({start, end}) => time.clock >= start && time.clock < end)) {
                    state.lastDate = date;
                    state.choices = [];
                    state.policyClarification = undefined;
                    yield date ? datedOpeningHoursReply(date) : openingHoursReply;
                    return;
                }
                if (date) fixedTimeSearch = {intent:"search",dateFrom:date,notBefore:time.clock,notAfter:time.clock};
            }
        }
        state.pendingLocalTime = undefined;
        if (!fixedTimeSearch && nextWeekCleaningSearch.test(preference)) {
            const weekday = new Date(input.today + "T12:00:00Z").getUTCDay();
            const sunday = addDays(input.today, 7 - weekday);
            fixedTimeSearch = {intent:"search",dateFrom:sunday,dateTo:addDays(sunday,6)};
        }
        if (!fixedTimeSearch && amendedTime && !amendedTime.needsPeriod && !priorDates.length && !priorWeek) {
            // A new voice turn may interrupt the answer before its date is committed.
            const interruptedDate = previousInput?.role === "user"
                ? explicitCleaningDate(previousInput.content, input.today, false) : undefined;
            const amendmentDate = interruptedDate && standaloneTime(interruptedDate.time) ? interruptedDate.date
                : userDay(proposal) ?? priorDate;
            if (amendmentDate) fixedTimeSearch = {intent:"search",dateFrom:amendmentDate,notBefore:amendedTime.clock,notAfter:amendedTime.clock};
            else {
                yield questions.date;
                return;
            }
        }
        if (!fixedTimeSearch && otherOpenings.test(preference)) {
            const date=userDay(proposal) ?? state.lastDate ?? userDay(savedAppointment);
            if (!date) {yield questions.date;return;}
            fixedTimeSearch={intent:"search",dateFrom:date};
        }
        const visible = proposal?.presented && !comparisonDates && !selectedDay && !replacesProposedDay ? proposal : null;
        const explicitWindowQuestion = isBookingWindowQuestion(text);
        const separateSearch = !visible ? separateNewCleaningSearch(text) : undefined;
        const lastMessage = input.history.at(-1);
        const previousReplyIsCurrent = !!reply && lastMessage?.role === "assistant" && lastMessage.content === reply;
        const listedChoices = state.choices ?? [];
        const option = /^option ([1-9]\d*)$/.exec(preference);
        const spokenOption = /^(first|second|third)(?: one)?$/.exec(preference);
        // Scope speech homophones to an actual choice list. "Book it" in this
        // selection utterance still needs a separate confirmation turn.
        const secondChoice = listedChoices.length >= 2 &&
            /^(?:(?:i'll take|i will take|i choose|i select|i want|select|choose|take) )?option (?:two|too|to)(?:[, ]+(?:please |and )?book it)?$/.test(preference);
        const optionNumber = secondChoice ? 2 : option ? Number(option[1]) : spokenOption ? calendarOrdinals.indexOf(spokenOption[1]) + 1
            : /^(?:one|two|three)$/.test(preference) ? calendarCardinals.indexOf(preference) + 1 : undefined;
        if (!fixedTimeSearch && !visible && optionNumber && previousReplyIsCurrent &&
            (reply.trimEnd().endsWith(openingsPrompt) || reply.trimEnd().endsWith(previousOpeningsPrompt))) {
            fixedTimeSearch = {intent:"search", option:optionNumber};
        }
        if (!fixedTimeSearch && visible && optionNumber) {
            presentation=visible;
            yield `The current offer is ${slotText(visible)}. ${bookingOfferPrompt}`;
            return;
        }
        if (!fixedTimeSearch && /^(?:(?:can|could) you |please )?(?:list|show(?: me)?) (?:the )?options$/.test(preference)) {
            if (visible) {
                presentation=visible;
                yield `The current offer is ${slotText(visible)}. ${bookingOfferPrompt}`;
            } else yield listedChoices.length ? "Available cleanings: " + list(listedChoices)
                : "I haven't listed any openings yet. What date and time would you like me to check?";
            return;
        }
        const assent = shortConsent.test(text.normalize("NFKC").trim());
        const completedOffer = input.previousCompletedOffer;
        const canConfirm = visible !== null && completedOffer?.proposalId === visible.proposal_id && completedOffer.revision === visible.proposal_revision;
        if (!visible && assent) {
            if (listedChoices.length) yield "Available cleanings: " + list(listedChoices);
            else if (savedAppointment) yield await lookup(state.lastOperation!);
            else yield "I haven't offered a specific appointment yet. What date and time would you like for your cleaning?";
            return;
        }
        if (visible && /^(?:next|not next)$/.test(preference)) {
            presentation=visible;
            yield `I heard “${preference}.” The current offer is ${slotText(visible)}. Say “Yes, please book it” to confirm it, or ask for another time. ${bookingOfferPrompt}`;
            return;
        }
        if (visible && assent && !canConfirm) {
            presentation=visible;
            yield `Please review this appointment before confirming: ${slotText(visible)}. ${bookingOfferPrompt}`;
            return;
        }
        const directConsent = canConfirm && assent;
        const explanation = /^(?:(?:can|could) you |please )?explain the (?:available )?(.+?) options?(?: before i decide| and how long the cleaning takes)?$/.exec(preference);
        const explainOffer = !!visible && !!explanation &&
            (!!standaloneTime(explanation[1]) || /^(?:[1-9]|1[0-2]|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve) o'clock$/.test(explanation[1]));
        const knownIntent: DentalIntent | undefined = fixedTimeSearch ?? (directConsent ? {intent:"affirm"} :
            explainOffer ? {intent:"explain"} : savedAppointmentLookup.test(preference) ? {intent:"appointments"} : undefined);
        let resolvedIntent = input.resolvedIntent;
        // A dated search can still need semantic constraints such as alternative
        // starts or a policy-first request. Confirmation needs no such enrichment.
        if (!resolvedIntent && (!knownIntent || (input.resolveIntent && fixedTimeSearch?.dateFrom))) {
            const turn = {
                text:separateSearch ?? text,today:input.today,timezone:zone,proposal:visible && {
                    proposal_id:visible.proposal_id,proposal_revision:visible.proposal_revision,starts_at_local:visible.starts_at_local,
                    ends_at_local:visible.ends_at_local,pair_id:visible.pair_id
                },choices:separateSearch ? [] : listedChoices.map(({starts_at_local,pair_id})=>({starts_at_local,pair_id})),
                history:input.history
            };
            try {
                resolvedIntent = await boundedRead(s=>input.resolveIntent ? input.resolveIntent(turn,s) :
                    interpretDentalTurn(input.ai,turn,s,input.deepSeek),signal);
            } catch(error) {
                input.signal.throwIfAborted();
                input.assertCurrent();
                if (!visible) throw error;
                presentation=visible;
                yield `I couldn't verify that request. The current offer is ${slotText(visible)}. ${bookingOfferPrompt}`;
                return;
            }
        }
        const interpreted = knownIntent ?? resolvedIntent;
        if (!interpreted) throw new Error("Missing dental intent");
        guard();
        // A standalone booking-window question is a read-only policy request.
        // Earlier messages or proposal context cannot turn it into another action.
        let intent: DentalIntent = explicitWindowQuestion ? { intent: "policy", topic: "plan" } : interpreted;
        if (separateSearch) {
            if (interpreted.intent === "search" && interpreted.dateFrom && !interpreted.option && !interpreted.mixedBoundary)
                intent = { ...interpreted, mixedBoundary: true, boundaryReason: "appointment_change" };
            else if (interpreted.intent === "clarify" || interpreted.intent === "search")
                intent = { intent: "clarify", question: "date", mixedBoundary: true, boundaryReason: "appointment_change" };
            else
                intent = { intent: "boundary", boundaryReason: "appointment_change" };
        }
        // "After work" supplies no clinic-local time. A model-generated range
        // cannot replace a preference the user has not stated.
        if (intent.intent === "search" && /\bafter work\b/i.test(text) &&
            !/\b(?:\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)|(?:[01]\d|2[0-3]):[0-5]\d|noon|midnight)\b/i.test(text)) {
            intent = { intent: "clarify", question: "time", mixedBoundary: intent.mixedBoundary, boundaryReason: intent.boundaryReason };
        }
        input.trace?.("effective intent",intent);
        const bookingWindowQuestion = explicitWindowQuestion || intent.policyFocus === "booking_window";
        if (existingDemoBooking && (intent.intent==="search" || intent.intent==="affirm" || intent.boundaryReason==="appointment_change")) {
            if (proposal) await store.invalidate(eventId);
            state.choices=[];
            yield existingBookingReply(existingDemoBooking);
            return;
        }
        if (intent.intent !== "policy" && !(intent.intent === "appointments" && intent.includePolicy))
            state.policyClarification = undefined;
        if(intent.intent==="affirm") {
            if(!visible) {
                yield state.lastOperation ? await lookup(state.lastOperation) : "Please select and review one specific appointment before confirming.";
                return;
            }
            if (!canConfirm) {
                presentation=visible;
                yield `Please review this appointment before confirming: ${slotText(visible)}. ${bookingOfferPrompt}`;
                return;
            }
            if (!directConsent) {
                const consent=await boundedRead(s=>verifyProposalConsent(input.ai,eventId,text,visible,s,input.deepSeek),signal);
                if (consent==="unconfirmed") {
                    presentation=visible;
                    yield `I haven't booked anything. The current offer is ${slotText(visible)}. ${bookingOfferPrompt}`;
                    return;
                }
                if (consent==="changed") {
                    await store.invalidate(eventId);
                    yield "I haven't booked that appointment. What date or time would you like me to check?";
                    return;
                }
            }
            const account=await tool("verify_patient_context",()=>store.verify(),r=>({plan:r.membership.effective_plan,rulesVersion:r.rules_version}));
            if(account.membership.effective_plan!==visible.effective_plan || account.rules_version!==visible.rules_version) {
                await store.invalidate(eventId);
                yield "The account or scheduling rules changed. Please ask me to check the latest window and prepare a fresh offer.";
                return;
            }
            await bookingPolicy("Current routine cleaning duration, booking window and exact final booking confirmation requirements", account.membership.effective_plan);
            guard();
            operationId=await store.authorize(eventId,visible.proposal_id,visible.proposal_revision);
            state.lastOperation=operationId;
            input.registered(operationId);
            guard();
            await tool("confirm_booking",()=>store.confirm(operationId!),r=>({status:r.operation_status}),"user_confirmation");
            yield await lookup(operationId);
            return;
        }
        if(visible && intent.intent==="clarify" && !intent.mixedBoundary && (intent.question==="request" || !intent.question)) {
            presentation=visible;
            yield `I haven't booked anything. The current offer is ${slotText(visible)}. ${bookingOfferPrompt}`;
            return;
        }
        if(intent.intent==="reject" || intent.intent==="search" || intent.intent==="clarify" || intent.intent==="boundary") {
            if(proposal && !comparisonDates && !selectedDay && !replacesProposedDay) await store.invalidate(eventId);
        }
        if(intent.mixedBoundary || intent.intent==="boundary") {
            const detail = intent.boundaryReason ? boundaryReplies[intent.boundaryReason] : boundaryReplies.unrelated;
            yield detail + " " + scope;
            if(intent.intent==="boundary") { yield " No appointment was created or changed."; return; }
            yield " ";
        }
        if(intent.intent==="reject") {
            state.choices=[];
            yield proposal ? "I have withdrawn the current proposal. Would another date or time work?" : "There is no pending proposal to withdraw. You can ask me to look up your saved cleanings.";
            return;
        }
        if(intent.intent==="clarify") {
            yield intent.question === "choice" && !listedChoices.length ? questions.date : questions[intent.question??"request"];
            return;
        }
        if(intent.intent==="explain") {
            if (!proposal) {yield "Which cleaning date and time would you like me to look up?";return;}
            presentation=proposal;
            const minutes=(Date.parse(proposal.ends_at_local)-Date.parse(proposal.starts_at_local))/60000;
            yield `The proposed routine cleaning is ${slotText(proposal)} for your signed-in account. The visit takes ${minutes} minutes. This option is available without a hold. Do you want me to book that appointment?`;
            return;
        }
        if(intent.intent==="appointments") {
            if (state.lastOperation) yield (await lookup(state.lastOperation))+" ";
            const result=await tool("get_my_appointments",()=>store.appointments(),r=>({count:r.appointments.length}));
            if(!state.lastOperation || result.appointments.length>1)
                yield result.appointments.length ? "Your saved cleanings: "+result.appointments.map(a=>slotText(a)+" ("+a.appointment_id+")").join("; ")+". " : "There are no saved appointments for your demo account. ";
            if(!intent.includePolicy) return;
        }
        if (intent.intent === "search" && !intent.option && !comparisonDates && !combined) {
            const requested = intent.dateFrom ?? (intent.notBefore ? userDay(proposal) ?? state.lastDate : undefined);
            if (requested && (!intent.dateTo || intent.dateTo === requested)) {
                const closed = await closedDayReply(requested);
                if (closed) { yield closed; return; }
            }
        }
        const account = await tool("verify_patient_context",()=>store.verify(),r=>({plan:r.membership.effective_plan,eligible:r.eligible_for_routine_cleaning,rulesVersion:r.rules_version}));
        const topic = bookingWindowQuestion ? "plan" :
            intent.intent==="search" ? "booking" : intent.topic??(intent.intent==="escalate"?"scope":"plan");
        if(intent.intent==="escalate") {
            yield "That issue needs staff review. " + await ticket("OUT_OF_SCOPE_REQUEST");
            return;
        }
        if(intent.intent==="policy" || intent.intent==="appointments") {
            const previous = !bookingWindowQuestion && state.policyClarification?.topic === topic
                ? state.policyClarification : undefined;
            const question = previous ? previous.question + "\nFollow-up: " + text : text;
            const result = await tool("retrieve_policy", async () => {
                try {
                    const passages = await input.retrieve(question, account.membership.effective_plan, topic);
                    return await verifyPolicyAnswer(input.ai, question, topic, passages, {
                        bookingWindowQuestion, plan: account.membership.effective_plan, today: input.today,
                        earliest: account.booking_window.earliest_local_date, latest: account.booking_window.latest_local_date_inclusive,
                        rulesVersion: account.rules_version,
                        eligible: account.eligible_for_routine_cleaning && account.adult_registration && account.registration_status === "existing"
                    }, signal, input.deepSeek);
                } catch (error) {
                    if (error instanceof DentalError && error.code === "POLICY_VERSION_MISMATCH") return conflictingPolicy;
                    if (error instanceof DentalError && error.code === "POLICY_EVIDENCE_INSUFFICIENT") return unsupportedPolicy;
                    throw error;
                }
            }, value => ({
                assessment: value.assessment, verifiedClaims: value.claims.length,
                verificationStatus: value.assessment === "SUPPORTED" ? "passed" :
                    value.next === "clarify" && !previous ? "needs_clarification" : "escalation_required"
            }));
            state.policyClarification = undefined;
            for (const claim of result.claims) {
                for (const source of claim.sources) if (!sources.some(item => item.id === source.id)) sources.push(source);
                yield claim.statement + " " + claim.sources.map(cite).join(" ") + " ";
            }
            if (result.assessment === "SUPPORTED") return;
            if (result.assessment === "CONFLICT") yield "The current policy sources disagree, so I can't confirm which rule applies. ";
            else if (result.assessment === "PARTIAL") yield "I could only verify part of your question. ";
            else yield "I couldn't verify an answer from the current booking policies. ";
            if (result.next === "clarify" && !previous && result.question) {
                state.policyClarification = { topic, question: text };
                yield result.question;
            } else {
                yield await ticket("POLICY_EVIDENCE_INSUFFICIENT");
            }
            return;
        }
        const passages = await bookingPolicy(retryText ?? text, account.membership.effective_plan);
        if (!account.eligible_for_routine_cleaning || !account.adult_registration || account.registration_status!=="existing") {
            yield "The clinic has not confirmed eligibility for this service. "+await ticket("SERVICE_ELIGIBILITY_UNCONFIRMED");
            return;
        }
        const window = account.booking_window;
        const planSource = passages.find(p=>p.documentId.toLowerCase().includes("membership"))??passages[0];
        if (combined) {
            const answer = await verifyPolicyAnswer(input.ai,combined.question,"plan",passages,{
                bookingWindowQuestion:true,plan:account.membership.effective_plan,today:input.today,
                earliest:window.earliest_local_date,latest:window.latest_local_date_inclusive,rulesVersion:account.rules_version,eligible:true
            },signal,input.deepSeek);
            if(answer.assessment!=="SUPPORTED") throw new DentalError(answer.assessment==="CONFLICT"?"POLICY_VERSION_MISMATCH":"POLICY_EVIDENCE_INSUFFICIENT");
            for (const claim of answer.claims) yield claim.statement+" "+claim.sources.map(cite).join(" ")+" ";
            const closed = await closedDayReply(combined.date);
            if (closed) { yield closed; return; }
            state.lastDate = combined.date;
            state.choices = [];
            if (combined.time.needsPeriod) {
                state.pendingLocalTime = combined.time.clock;
                yield ambiguousTimeReply(combined.date);
                return;
            }
            const {calendar} = await rulesForTurn();
            if (clinicTime && !calendar.local_open_intervals.some(({start,end}) => combined.time.clock >= start && combined.time.clock < end)) {
                yield datedOpeningHoursReply(combined.date);
                return;
            }
        } else if (!retryText && !(input.availabilityFirst && intent.intent==="search" && !resolvedIntent?.includePolicy)) {
            yield `Your ${account.membership.effective_plan.replace("_"," ")} plan allows booking from ${window.earliest_local_date} through ${window.latest_local_date_inclusive}, inclusive. ${cite(planSource)} `;
        }
        if (comparisonDates) {
            const {calendar} = await rulesForTurn();
            const options = [];
            const unavailable = [];
            for (const day of comparisonDates) {
                if (clinicTime && (day < window.earliest_local_date || day > window.latest_local_date_inclusive)) {
                    unavailable.push(labelDate(day) + " is outside your booking window.");
                    continue;
                }
                if (clinicTime && !clinicOpenOn(day, calendar)) {
                    unavailable.push("The clinic is closed on " + labelDate(day) + ".");
                    continue;
                }
                const result = await tool("search_availability",()=>searchSlots({
                    service_id:defaults.services[0].service_id,date_from:day,date_to:day,limit:1
                }),r=>({count:r.candidates.length}));
                if (result.candidates[0]) options.push(result.candidates[0]);
                else unavailable.push("I couldn't find a cleaning on " + labelDate(day) + ".");
            }
            state.choices = options.map(({candidate_id,starts_at_local,ends_at_local,pair_id})=>({candidate_id,starts_at_local,ends_at_local,pair_id}));
            if (unavailable.length) yield unavailable.join(" ") + " ";
            yield options.length ? "Available cleanings: " + list(options) : "What other day works for you?";
            return;
        }
        const requestedStarts=comparisonTimes ?? (resolvedIntent?.dateFrom===intent.dateFrom ? resolvedIntent?.exactStarts : undefined);
        if (requestedStarts && intent.dateFrom) {
            const day = intent.dateFrom;
            state.lastDate = day;
            state.dateOptions = undefined;
            state.preferredWeek = undefined;
            state.choices = [];
            if (clinicTime && (day < window.earliest_local_date || day > window.latest_local_date_inclusive)) {
                yield labelDate(day) + " is outside your booking window. What other date works for you?";
                return;
            }
            const unavailable:string[]=[];
            for (const time of requestedStarts) {
                const result = await tool("search_availability",()=>searchSlots({
                    service_id:defaults.services[0].service_id,date_from:day,date_to:day,limit:1,
                    time_preferences:{not_before:time,not_after:time}
                }),r=>({count:r.candidates.length}));
                const candidate = result.candidates[0];
                if (candidate) {
                    const {candidate_id,starts_at_local,ends_at_local,pair_id} = candidate;
                    state.choices.push({candidate_id,starts_at_local,ends_at_local,pair_id});
                } else {
                    const [hour,minute]=time.split(":");
                    unavailable.push(`${Number(hour)%12||12}:${minute} ${Number(hour)<12?"AM":"PM"}`);
                }
            }
            if (unavailable.length) yield `No opening at ${unavailable.join(" or ")} on ${labelDate(day)}. `;
            yield state.choices.length ? "Available cleanings: " + list(state.choices)
                : "What other time should I check?";
            return;
        }
        let candidateId:string|undefined;
        if(intent.option) {
            candidateId=state.choices?.[intent.option-1]?.candidate_id;
            if(!candidateId) {yield questions.choice;return;}
        } else {
            const from = intent.dateFrom ?? (intent.notBefore ? userDay(proposal)??state.lastDate : undefined);
            if(!from) {yield questions.date;return;}
            const to = intent.dateTo??from;
            state.lastDate=from===to?from:undefined;
            state.dateOptions=undefined;
            state.preferredWeek=undefined;
            const search=await tool("search_availability",()=>searchSlots({service_id:defaults.services[0].service_id,date_from:from,date_to:to,limit:defaults.search.maximum_result_count,
                ...(intent.notBefore||intent.notAfter ? {time_preferences:{not_before:intent.notBefore??"00:00",not_after:intent.notAfter??"23:59"}} : {})}),r=>({count:r.candidates.length}));
            let slots=search.candidates;
            let alternatives=false;
            const exactCorrection = intent.notBefore && intent.notBefore === intent.notAfter &&
                (amendedTime || changeDate || retryText || (explicitDate && "spokenRestatement" in explicitDate && explicitDate.spokenRestatement) || proposal || state.choices?.length);
            if(!slots.length && !exactCorrection && (intent.notBefore || intent.notAfter) && from===to) {
                const other=await tool("search_availability",()=>searchSlots({service_id:defaults.services[0].service_id,date_from:from,date_to:to,limit:defaults.search.maximum_result_count}),r=>({count:r.candidates.length}));
                slots=other.candidates;alternatives=slots.length>0;
            }
            state.choices=[];
            if(!slots.length) {yield "There is no opening for that request. What other time or date works for you?";return;}
            if(alternatives || (slots.length>1 && !(from===to && !!intent.notBefore && intent.notBefore===intent.notAfter))) {
                // Keep distinct start times first. Each numbered option identifies its actual provider.
                const options=slots.filter((c,i)=>slots.findIndex(s=>s.starts_at_local===c.starts_at_local)===i).slice(0,3);
                state.choices=options.map(({candidate_id,starts_at_local,ends_at_local,pair_id})=>({candidate_id,starts_at_local,ends_at_local,pair_id}));
                yield (alternatives ? "Your requested time is unavailable. Other openings on the same date: " : "Available cleanings: ")+list(options);
                return;
            }
            candidateId=slots[0].candidate_id;
        }
        const evidenceId=crypto.randomUUID();
        await store.saveEvidence({evidence_id:evidenceId,effective_plan:account.membership.effective_plan,rules_id:account.rules_id,rules_version:account.rules_version,
            usable_for_booking:true,sources:passages});
        guard();
        const current=await tool("prepare_booking",()=>store.prepare(candidateId!,evidenceId,eventId),r=>({revision:r.proposal_revision,createsHold:false}));
        state.choices=[];presentation=current;
        if (retryText) {
            yield `I checked the time you asked for. ${slotText(current)} is available. ${bookingOfferPrompt}`;
            return;
        }
        const minutes=(Date.parse(current.ends_at_local)-Date.parse(current.starts_at_local))/60000;
        yield `For ${account.display_name}, I can offer a ${minutes}-minute routine cleaning on ${slotText(current)}. ${bookingOfferPrompt}`;
    } catch(error) {
        if(input.signal.aborted) throw error;
        if(error instanceof DentalError && currentRuleIssues.has(error.code)) {
            const reason = error.code==="POLICY_VERSION_MISMATCH" ? "POLICY_EVIDENCE_INSUFFICIENT":error.code;
            const detail = error.code === "POLICY_VERSION_MISMATCH"
                ? "The current policy sources disagree with the active booking rules. I can't continue the booking check. "
                : "I couldn't verify the account or current booking policy. ";
            try { yield detail+await ticket(reason); }
            catch { failure="tool_failure";yield "The required evidence is unavailable, and I could not verify a saved staff-review ticket. Please contact reception."; }
        } else if(error instanceof DentalError && error.code==="APPOINTMENT_ALREADY_BOOKED") {
            state.choices=[];
            const booking = await store.currentDemoBooking();
            yield booking ? existingBookingReply(booking) : "Another request booked an appointment. Please look up your saved booking or contact reception.";
        } else if(operationId && error instanceof DentalError && error.code==="SLOT_UNAVAILABLE") {
            yield await lookup(operationId);
        } else if(error instanceof DentalError && knownErrors[error.code]) {
            yield knownErrors[error.code];
        } else if(operationId) {
            try { yield await lookup(operationId); }
            catch {failure="outcome_unknown";yield "I cannot verify the booking outcome yet. The original operation reference is saved. Please ask for its status before making another request.";}
        } else {
            failure=failureCode(error);
            yield failure==="tool_failure"?"The required booking check did not finish. Please ask me to check again.":recoveryText(failure);
        }
    } finally {
        if(!input.signal.aborted) input.save({state,sources,proposal:presentation,failure});
    }
}
