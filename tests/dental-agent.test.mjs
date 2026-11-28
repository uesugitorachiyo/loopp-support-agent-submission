import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { dentalConversation } from "../src/dental/agent.ts";
import { parseIntent, parseRecordingIntent, verifyProposalConsent } from "../src/dental/agent-intent.ts";
import { dentalTrace } from "../src/observability.ts";
import { defaults, DentalError } from "../src/dental/domain.ts";
import { TurnLedger } from "../src/conversation.ts";

const proposal = {
    proposal_id:"proposal-owned",proposal_revision:2,starts_at_local:"2026-12-01T14:00:00-08:00",ends_at_local:"2026-12-01T15:00:00-08:00",
    pair_id:"pair_a",policy_evidence_id:"evidence",presented:true,effective_plan:"care_member",rules_version:"1.0.0"
};
const verified = {display_name:"Demo Patient",adult_registration:true,registration_status:"existing",eligible_for_routine_cleaning:true,
    rules_id:"demo",rules_version:"1.0.0",booking_window:{earliest_local_date:"2026-12-01",latest_local_date_inclusive:"2026-12-30"},membership:{effective_plan:"care_member"}};
const passage = {documentId:"POL-MEMBERSHIP-CARE-001",id:"chunk",title:"Care member",version:"1.0.0",lineStart:2,lineEnd:3,text:"Care membership affects the scheduling window."};
const decision={decision:"AFFIRM_CURRENT",final_user_event_id:"final-owned",proposal_id:proposal.proposal_id,proposal_revision:proposal.proposal_revision,amendments:[],clarification_question:null,reason_code:"CLEAR_CURRENT_ACCEPTANCE"};
const completedOffer={requestId:"previous-offer",proposalId:proposal.proposal_id,revision:proposal.proposal_revision};
function mockAI(...responses) {
    let calls=0;
    return {get calls(){return calls;},async run(model,input){
        assert.equal(model,"@cf/qwen/qwen3.8-27b");
        assert.equal(input.chat_template_kwargs.enable_thinking,false);
        const request = JSON.parse(input.messages.find(message => message.role === "user").content);
        assert.equal(input.max_tokens, request.task === "verify_dental_policy" ? 600 : 300);
        const data=responses[calls++];
        assert.ok(data,"Unexpected inference");
        return {choices:[{finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(data)}}],usage:{prompt_tokens:50,completion_tokens:22}};
    }};
}
function fixture(text,responses,changes={}) {
    const events=[],registrations=[],writes=[];
    let saved;
    const store={
        async pendingOperations(){return [];},async recentOperations(){return [];},async currentProposal(){return proposal;},async verify(){return verified;},
        async activeRules(){return defaults;},
        async invalidate(){},async authorize(e,id,rev){assert.equal(e,"final-owned");assert.equal(id,proposal.proposal_id);assert.equal(rev,2);return "op-owned";},
        async confirm(op){writes.push(op);return {operation_status:"succeeded"};},async status(){return {status:"succeeded",appointment_id:"appointment-saved",appointment_summary:proposal};},
        async search(){return {candidates:[{...proposal,candidate_id:"candidate"}]};},async saveEvidence(){},async prepare(){return proposal;},
        ...changes
    };
    const input={store,ai:mockAI(...responses),state:{},eventId:"final-owned",text,today:"2026-11-30",requestId:"req",history:[],
        signal:new AbortController().signal,assertCurrent(){},async retrieve(){return [passage];},publish:e=>events.push(e),registered:o=>registrations.push(o),save:s=>{saved=s;}};
    return {input,events,registrations,writes,get saved(){return saved;}};
}
async function consume(input){const chunks=[];for await(const part of dentalConversation(input))chunks.push(part);return chunks;}

test("a restated date with separated start times checks only those starts in order",async()=>{
    const queries=[];
    const text="I want a schedule of cleaning on December sixteen at ten AM or two PM.";
    const fx=fixture(text,[],{async currentProposal(){return null},async search(query){
        queries.push(query.time_preferences);
        const clock=query.time_preferences.not_before;
        return {candidates:[{...proposal,candidate_id:clock,starts_at_local:"2026-12-16T"+clock+":00-08:00"}]};
    }});
    const search={intent:"search",dateFrom:"2026-12-16",exactStarts:["10:00","14:00"]};
    fx.input.resolvedIntent=parseRecordingIntent(JSON.stringify(search),text);
    await consume(fx.input);
    assert.deepEqual(queries,search.exactStarts.map(time=>({not_before:time,not_after:time})));
    assert.deepEqual(fx.saved.state.choices.map(c=>c.candidate_id),search.exactStarts);
    assert.deepEqual(parseRecordingIntent(JSON.stringify({...search,notAfter:"14:00"}),text),{intent:"clarify",question:"time"});
    const range={intent:"search",dateFrom:"2026-12-16",notBefore:"10:00",notAfter:"14:00"};
    assert.deepEqual(parseRecordingIntent(JSON.stringify(range),"Any time between ten and two"),range);
});

test("recording availability answers preserve explicitly requested policy order",async()=>{
    for(const includePolicy of [false,true]){
        const fx=fixture(includePolicy?"Please explain my membership first, then check the available times.":"Could you check the available times?",[],{
            async currentProposal(){return null;},
            async search(){return {candidates:["10:00","11:00"].map((time,i)=>({...proposal,candidate_id:String(i),starts_at_local:"2026-12-16T"+time+":00-08:00"}))};}
        });
        fx.input.availabilityFirst=true;
        fx.input.resolvedIntent={intent:"search",dateFrom:"2026-12-16",notBefore:"10:00",notAfter:"14:00",includePolicy};
        const chunks=await consume(fx.input);
        assert.match(chunks[0],includePolicy?/plan allows booking/:/Available cleanings/);
        assert.match(chunks.join(""),/10:00 AM/);
        assert.deepEqual(fx.writes,[]);
    }
});

test("compound cleaning requests explain the verified plan before checking the requested start", async () => {
    const requests = [
        "Can you help me book my routine cleaning tomorrow at ten in the morning? Before booking, tell me what my membership allows.",
        "Could you pencil me in for a cleaning at 10 AM tomorrow? First, what does my plan let me book?",
        "How far ahead can I book a cleaning? Could you also check tomorrow at ten in the morning?",
        "Please schedule my cleaning at ten in the morning on December first, but first explain what my plan allows."
    ];
    for (const text of requests) {
        let searched = false;
        const fx = fixture(text, [], {
            async currentProposal(){return null;},
            async search(query){
                searched = true;
                assert.equal(query.date_from,"2026-12-01");
                assert.equal(query.date_to,query.date_from);
                assert.deepEqual(query.time_preferences,{not_before:"10:00",not_after:"10:00"});
                return {candidates:[{...proposal,candidate_id:"ten-am",starts_at_local:"2026-12-01T10:00:00-08:00"}]};
            }
        });
        fx.input.retrieve = async () => [{...passage,heading:"Active membership and booking window",
            text:"The booking horizon ends today plus 30 calendar days, inclusive."}];
        const stream = dentalConversation(fx.input);
        assert.match((await stream.next()).value,/30 calendar days.*Care member/s);
        assert.equal(searched,false);
        for await (const part of stream) assert.equal(typeof part,"string");
        assert.equal(searched,true);
        assert.equal(fx.saved.failure,undefined);
        assert.deepEqual(fx.writes,[]);
    }
});

test("an unavailable corrected start never offers a later slot", async () => {
    const fx = fixture("Actually, could we do December second at two PM instead?", [], {
        async search(query){
            assert.equal(query.date_from,"2026-12-02");
            assert.deepEqual(query.time_preferences,{not_before:"14:00",not_after:"14:00"});
            return {candidates:[]};
        }
    });
    assert.match((await consume(fx.input)).join(""),/no opening for that request/);
    assert.equal(fx.saved.failure,undefined);
    assert.deepEqual(fx.writes,[]);
});

test("the reported voice conversation keeps December 2 through a time correction and never books on an unselected list", async (t) => {
    const db = new DatabaseSync(":memory:");
    t.after(()=>db.close());
    let now = Date.parse("2026-11-27T18:00:00Z");
    const ledger = new TurnLedger({exec(query,...bindings){
        const statement = db.prepare(query);
        const rows = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings),[]);
        return {toArray:()=>rows};
    }},()=>now,null);
    let current = null;
    const history = [];
    const queries = [];
    const openings = {
        "10:00": { ...proposal, candidate_id:"morning", proposal_id:"morning-proposal",
            starts_at_local:"2026-12-02T10:00:00-08:00", ends_at_local:"2026-12-02T11:00:00-08:00" },
        "14:00": { ...proposal, candidate_id:"afternoon", proposal_id:"afternoon-proposal",
            starts_at_local:"2026-12-02T14:00:00-08:00", ends_at_local:"2026-12-02T15:00:00-08:00" }
    };
    const turns = [
        ["What appointments do I have?", /no saved appointments/],
        ["How far ahead can I book cleaning with my membership?", /30 calendar days/],
        ["Uh, do you have opening on December second at ten AM?", /December 2, 2026, 10:00 AM/],
        ["What? I just said December second at ten AM.", /December 2, 2026, 10:00 AM/],
        ["Actually, make it two PM.", /December 2, 2026, 2:00 PM/],
        ["I want to book appointment on December second at ten AM or two PM.", /Available cleanings:.*10:00 AM.*2:00 PM/],
        ["Yes. Please book it.", /Which option would you like\?/],
        ["Can you list options", /Available cleanings:.*10:00 AM.*2:00 PM/],
        ["First one.", /December 2, 2026, 10:00 AM.*Would you like me to book it/],
        ["One.", /The current offer is .*December 2, 2026, 10:00 AM/],
        ["I want to make appointment for my dental clean... cleaning on December second at two PM.", /December 2, 2026, 2:00 PM/],
        ["Oh, can you also check December second at ten AM?", /December 2, 2026, 10:00 AM/],
        ["Can you check December second at ten AM?", /December 2, 2026, 10:00 AM/]
    ];
    for (const [index, [text, expected]] of turns.entries()) {
        now += 10000;
        const requestId = crypto.randomUUID();
        const source = index === 0 ? "chat" : "voice";
        const beforeTurn = ledger.dentalTranscript();
        assert.equal(ledger.reserve(requestId,source,text).kind,"accepted");
        ledger.recordMessage("user",text,requestId,source);
        const fx = fixture(text, index === 1 ? [{intent:"policy", topic:"plan"}] : [], {
            async appointments(){return {appointments:[]};},
            async currentProposal(){return current;},
            async invalidate(){current=null;},
            async search(query){
                const {not_before:from,not_after:to} = query.time_preferences;
                queries.push([query.date_from,from,to]);
                return {candidates:[openings[from]]};
            },
            async prepare(candidateId){
                current = Object.values(openings).find(opening=>opening.candidate_id===candidateId);
                assert.ok(current);
                return current;
            }
        });
        Object.assign(fx.input, {today:"2026-11-27",requestId,state:ledger.context.dental ?? {},history,
            previousCompletedReply:ledger.latestCompletedReply(),
            previousCompletedOffer:ledger.previousCompletedDentalOffer(requestId)});
        fx.input.store.verify = async () => ({...verified,booking_window:{
            earliest_local_date:"2026-11-28",latest_local_date_inclusive:"2026-12-27"
        }});
        fx.input.retrieve = async () => [{...passage,heading:"Active membership and booking window",
            text:"An eligible patient may book through today's clinic-local date plus 30 calendar days, inclusive."}];
        const reply = (await consume(fx.input)).join("");
        assert.match(reply, expected, text);
        assert.equal(fx.saved.failure,undefined);
        assert.equal(fx.input.ai.calls,index === 1 ? 1 : 0);
        assert.deepEqual(fx.registrations,[]);
        assert.deepEqual(fx.writes,[]);
        ledger.recordMessage("assistant",reply,requestId,source);
        const quote = content => "> "+content.replaceAll("\n","\n> ")+"\n\n";
        assert.equal(ledger.dentalTranscript(),(beforeTurn || "# Conversation\n\n")+
            "## user ("+source+")\n\n"+quote(text)+"## assistant ("+source+")\n\n"+quote(reply));
        assert.equal(ledger.finish(requestId,"completed",{dental:fx.saved.state}),true);
        if (index >= 2) assert.equal(ledger.context.dental.lastDate,"2026-12-02");
        if (index === 6) assert.equal(fx.saved.proposal,undefined);
        const offered = fx.saved.proposal;
        if (offered) ledger.recordCompletedDentalOffer(requestId,offered.proposal_id,offered.proposal_revision);
        history.push({role:"user",content:text},{role:"assistant",content:reply});
    }
    assert.deepEqual(queries,["10:00","10:00","14:00","10:00","14:00","14:00","10:00","10:00"].map(time=>["2026-12-02",time,time]));
});

test("a fresh conversation rejects early voice assent and an interrupted date can only inform a new search", async () => {
    const fresh = fixture("Yes. Please book it.",[],{async currentProposal(){return null;}});
    assert.match((await consume(fresh.input)).join(""), /I haven't offered a specific appointment yet/);
    assert.deepEqual(fresh.registrations,[]);
    assert.deepEqual(fresh.writes,[]);
    assert.equal(fresh.input.ai.calls,0);

    const correction = fixture("Actually, could you check two PM instead?",[],{
        async currentProposal(){return null;},
        async search(query){
            assert.equal(query.date_from,"2026-12-02");
            assert.deepEqual(query.time_preferences,{not_before:"14:00",not_after:"14:00"});
            return {candidates:[{...proposal,candidate_id:"afternoon"}]};
        },
        async prepare(){return {...proposal, starts_at_local:"2026-12-02T14:00:00-08:00",ends_at_local:"2026-12-02T15:00:00-08:00"};}
    });
    correction.input.history = [{role:"user",content:"Can you check December second at ten AM?"}];
    assert.match((await consume(correction.input)).join(""), /December 2, 2026, 2:00 PM/);
    assert.deepEqual(correction.writes,[]);
    assert.equal(correction.input.ai.calls,0);
});

test("a spoken statement of preference replaces the time without changing the date or confirming", async () => {
    const offeredMorning = {...proposal,
        starts_at_local:"2026-12-02T10:00:00-08:00",ends_at_local:"2026-12-02T11:00:00-08:00"};
    const offeredAfternoon = {...offeredMorning,proposal_id:"afternoon",proposal_revision:3,
        starts_at_local:"2026-12-02T14:00:00-08:00",ends_at_local:"2026-12-02T15:00:00-08:00"};
    for (const text of ["I actually could take 2 PM instead.","I could take two p.m. instead.",
        "Actually, I can do 2 p.m. instead.","I would prefer two PM instead.",
        "Oh, actually, two PM.", "No. No. I want the two PM on the same day."]) {
        let withdrawn=false;
        const fx = fixture(text,[],{
            async currentProposal(){return offeredMorning;},
            async invalidate(){withdrawn=true;},
            async search(query){
                assert.equal(withdrawn,true);
                assert.equal(query.date_from,"2026-12-02");
                assert.equal(query.date_to,"2026-12-02");
                assert.deepEqual(query.time_preferences,{not_before:"14:00",not_after:"14:00"});
                return {candidates:[{...offeredAfternoon,candidate_id:"afternoon"}]};
            },
            async prepare(){return offeredAfternoon;}
        });
        fx.input.state.lastDate="2026-12-02";
        fx.input.previousCompletedOffer=completedOffer;
        assert.match((await consume(fx.input)).join(""), /December 2, 2026, 2:00 PM.*Would you like me to book it/,text);
        assert.equal(fx.saved.proposal.proposal_id,"afternoon");
        assert.equal(fx.input.ai.calls,0);
        assert.deepEqual(fx.registrations,[]);
        assert.deepEqual(fx.writes,[]);
    }
    const afterBooking = fixture("I actually could take 2 PM instead.",[],{
        async currentProposal(){return null;},
        async currentDemoBooking(){return {...offeredMorning,appointment_id:"saved-morning"};}
    });
    assert.match((await consume(afterBooking.input)).join(""), /already have.*saved-morning.*reception/is);
    assert.ok(!afterBooking.events.some(event=>event.name==="search_availability"));
    assert.equal(afterBooking.input.ai.calls,0);
});

test("an upcoming demo appointment suppresses new offers and directs the patient to reception",async()=>{
    for (const text of ["Are there any other openings next week?", "I'd like to book a cleaning.", "Please cancel my appointment.", "Yes, please book it."]) {
        const fx=fixture(text,[],{async currentProposal(){return null;},async currentDemoBooking(){return {...proposal,appointment_id:"appointment-existing"};}});
        const reply=(await consume(fx.input)).join("");
        assert.match(reply,/already have.*appointment-existing.*reception/is);
        assert.equal(fx.input.ai.calls,0);
        assert.deepEqual(fx.writes,[]);
        assert.ok(!fx.events.some(event=>event.name==="search_availability"));
    }
});

const timeQuestion = "What time or time range works for you, in Pacific time?";

test("a request to find a cleaning next week searches the upcoming calendar week without a model call", async () => {
    for (const [today, dateFrom, dateTo, opening] of [
        ["2026-11-26", "2026-11-29", "2026-12-05", "2026-11-30"],
        ["2026-11-30", "2026-12-06", "2026-12-12", "2026-12-07"]
    ]) {
        const fx = fixture("Can you find a routine cleaning next week?", [], {
            async currentProposal(){return null;},
            async search(query){
                assert.equal(query.date_from,dateFrom);
                assert.equal(query.date_to,dateTo);
                return {candidates:["09","10"].map(hour=>({...proposal,candidate_id:hour,
                    starts_at_local:opening+"T"+hour+":00:00-08:00",ends_at_local:opening+"T"+(Number(hour)+1)+":00:00-08:00"}))};
            }
        });
        fx.input.today=today;
        assert.match((await consume(fx.input)).join(""), /Available cleanings:.*Monday/i);
        assert.equal(fx.input.ai.calls,0);
        assert.deepEqual(fx.writes,[]);
    }
});

test("relative dates use the clinic calendar and explain weekend or configured closures", async () => {
    const examples = [
        ["2026-11-26","I want cleaning the day after tormorrow","Saturday, November 28","Monday, November 30",[]],
        ["2026-11-26","I'd like a cleaning the day after tomorrow at 10 AM.","Saturday, November 28","Monday, November 30",[]],
        ["2026-11-27","tomorrow","Saturday, November 28","Tuesday, December 1",["2026-11-30"]],
        ["2026-12-31","in two days","Saturday, January 2","Monday, January 4",[]]
    ];
    for (const [today,text,closed,next,closures] of examples) {
        const fx = fixture(text, [], {
            async currentProposal(){return null;},
            async activeRules(){return {...defaults,calendar:{...defaults.calendar,configured_closures:closures}};},
            async search(){assert.fail("A closed day must not search for slots");}
        });
        fx.input.today=today;
        const reply=(await consume(fx.input)).join("");
        assert.match(reply,new RegExp("clinic is closed on "+closed+". The next clinic day is "+next));
        assert.equal(fx.input.ai.calls,0);
        assert.deepEqual(fx.events,[]);
        assert.deepEqual(fx.writes,[]);
    }
});

test("a time-only answer outside clinic hours cannot get stuck waiting for the planner", async () => {
    for (const text of ["7am", "7 in the morning", "8:59 AM", "noon", "5 p.m.", "midnight"]) {
        const fx = fixture(text, [], {
            async currentProposal() { return null; },
            async activeRules() { return defaults; }
        });
        fx.input.previousCompletedReply = timeQuestion;
        let calls = 0;
        fx.input.ai = { async run() { calls++; throw new DOMException("Timed out", "TimeoutError"); } };
        assert.match((await consume(fx.input)).join(""), /outside the clinic's opening hours.*Pacific time/);
        assert.equal(calls, 0);
        assert.deepEqual(fx.events, []);
        assert.deepEqual(fx.registrations, []);
        assert.deepEqual(fx.writes, []);
        assert.equal(fx.saved.failure, undefined);
    }
});

test("opening times, mixed requests, and an active proposal keep their normal interpretation", async () => {
    for (const [text, previousReply, hasProposal] of [
        ["9am", timeQuestion, false], ["1pm", timeQuestion, false],
        ["7am", undefined, false], ["7am", timeQuestion, true],
        ["not 7am", timeQuestion, false], ["7am or 9am", timeQuestion, false],
        ["7am Eastern", timeQuestion, false], ["7am and cancel my saved booking", timeQuestion, false]
    ]) {
        const fx = fixture(text, [{ intent: "clarify", question: "time" }], {
            async currentProposal() { return hasProposal ? proposal : null; },
            async activeRules() { return defaults; }
        });
        fx.input.previousCompletedReply = previousReply;
        assert.equal((await consume(fx.input)).join(""), timeQuestion);
        assert.equal(fx.input.ai.calls, 1);
        assert.deepEqual(fx.writes, []);
    }
});

test("Friday the week after next uses the clinic calendar and asks for AM or PM", async () => {
    const examples = [
        ["2026-11-26", "再来週の金曜日の 七時半", "2026-12-11"],
        ["2026-11-26", "再来週の金曜日の 五時半", "2026-12-11"],
        ["2026-11-26", "再来週の金曜日の 十二時", "2026-12-11"],
        ["2026-11-29", "Friday the week after next at 12", "2026-12-11"],
        ["2026-11-30", "Friday the week after next at 7:30", "2026-12-18"],
        ["2026-12-28", "Friday of the week after next at 5:30", "2027-01-15"]
    ];
    for (const [today, text, date] of examples) {
        const fx = fixture(text, [], { async currentProposal() { return null; } });
        fx.input.today = today;
        assert.equal((await consume(fx.input)).join(""), "Did you mean AM or PM? For " + date + ", in Pacific time.");
        assert.equal(fx.saved.state.lastDate, date);
        assert.equal(fx.input.ai.calls, 0);
        assert.deepEqual(fx.events, []);
        assert.deepEqual(fx.writes, []);
    }
});

test("Friday the week after next uses the clinic calendar and asks for AM or PM", async () => {
    const examples = [
        ["2026-11-26", "再来週の金曜日の 七時半", "2026-12-11"],
        ["2026-11-26", "再来週の金曜日の 五時半", "2026-12-11"],
        ["2026-11-26", "再来週の金曜日の 十二時", "2026-12-11"],
        ["2026-11-29", "Friday the week after next at 12", "2026-12-11"],
        ["2026-11-30", "Friday the week after next at 7:30", "2026-12-18"],
        ["2026-12-28", "Friday of the week after next at 5:30", "2027-01-15"]
    ];
    for (const [today, text, date] of examples) {
        const fx = fixture(text, [], { async currentProposal() { return null; } });
        fx.input.today = today;
        assert.equal((await consume(fx.input)).join(""), "Did you mean AM or PM? For " + date + ", in Pacific time.");
        assert.equal(fx.saved.state.lastDate, date);
        assert.equal(fx.input.ai.calls, 0);
        assert.deepEqual(fx.events, []);
        assert.deepEqual(fx.writes, []);
    }
});

test("the reported Monday requests stay on November 30 even with stale Tuesday options", async () => {
    for (const text of [
        "okay I want to schedule clean up on next mon.", "next monday", "I said Monday",
        "I want cleaning on next Monday.", "I'd like a cleaning on next Monday.",
        "I want cleaning on next Mon", "Uh maybe next Monday.", "Um, maybe next Monday."
    ]) {
        const fx = fixture(text, [], {
            async currentProposal() { return null; },
            async search() { assert.fail("Ask for a time before searching"); }
        });
        fx.input.today = "2026-11-26";
        fx.input.state.choices = [{ ...proposal, candidate_id: "old-tuesday" }];
        assert.equal((await consume(fx.input)).join(""), "Do you mean Monday, November 30? " + timeQuestion);
        assert.equal(fx.input.ai.calls, 0);
        assert.deepEqual(fx.events, []);
        assert.equal(fx.saved.state.lastDate, "2026-11-30");
        assert.deepEqual(fx.saved.state.choices, []);
        assert.deepEqual(fx.writes, []);
    }
});

test("a spoken correction replaces a pending Tuesday proposal with the requested Monday", async () => {
    let invalidations = 0;
    const fx = fixture("No, not Tuesday, Monday.", [], {
        async invalidate(event) { assert.equal(event, "final-owned"); invalidations++; },
        async search() { assert.fail("Ask for Monday's time before searching"); }
    });
    fx.input.today = "2026-11-26";
    fx.input.state.lastDate = "2026-12-01";
    assert.equal((await consume(fx.input)).join(""), "Do you mean Monday, November 30? " + timeQuestion);
    assert.equal(fx.saved.state.lastDate, "2026-11-30");
    assert.equal(fx.input.ai.calls, 0);
    assert.equal(invalidations, 1);
    assert.deepEqual(fx.writes, []);
});

test("Monday clarification saves the date, handles yes or no, and asks AM or PM for a bare time",async()=>{
    const prior = "Do you mean Monday, November 30? " + timeQuestion;
    const changes = {async currentProposal(){return null;}, async search(){assert.fail("No search before a time preference");}};
    for (const [text, expected, saved] of [
        ["Yes", "What time or time range works for you on Monday, November 30, in Pacific time?", "2026-11-30"],
        ["No", "Which calendar date works for your cleaning?", undefined],
        ["10", "Did you mean AM or PM? For 2026-11-30, in Pacific time.", "2026-11-30"]
    ]) {
        const fx = fixture(text, [], changes);
        fx.input.today = "2026-11-26";
        fx.input.state.lastDate = "2026-11-30";
        fx.input.previousCompletedReply = prior;
        assert.equal((await consume(fx.input)).join(""), expected);
        assert.equal(fx.saved.state.lastDate, saved);
        assert.equal(fx.input.ai.calls, 0);
        assert.deepEqual(fx.events, []);
        assert.deepEqual(fx.writes, []);
    }
});

test("hesitant weekday choices preserve both dates and shift together when the week changes", async () => {
    let state = {};
    const base = {async currentProposal(){return null;}, async search(){assert.fail("A date preference alone must not search");}};
    for (const [text, expected, dates] of [
        ["Hmm, maybe Monday or Tuesday.", /Monday, November 30 or Tuesday, December 1/, ["2026-11-30", "2026-12-01"]],
        ["Actually, maybe the week after next.", /Monday, December 7 or Tuesday, December 8/, ["2026-12-07", "2026-12-08"]],
        ["10 AM", /Which day and time works better/, ["2026-12-07", "2026-12-08"]],
        ["Tuesday sounds better.", /time or time range.*Tuesday, December 8/, undefined]
    ]) {
        const fx = fixture(text, [], base);
        fx.input.today = "2026-11-26";
        fx.input.state = state;
        assert.match((await consume(fx.input)).join(""),expected);
        state = fx.saved.state;
        assert.deepEqual(state.dateOptions,dates);
        assert.equal(fx.input.ai.calls,0);
        assert.deepEqual(fx.events,[]);
        assert.deepEqual(fx.writes,[]);
    }
    assert.equal(state.lastDate,"2026-12-08");
});

test("a same-message week correction and Japanese weekday preferences resolve the same dates", async () => {
    for (const text of ["Monday or Tuesday, but maybe the week after next.", "月曜日か火曜日、でも再来週かな。"]) {
        const fx = fixture(text, [], {async currentProposal(){return null;}});
        fx.input.today="2026-11-26";
        assert.match((await consume(fx.input)).join(""),/Monday, December 7 or Tuesday, December 8/);
        assert.deepEqual(fx.saved.state.dateOptions,["2026-12-07","2026-12-08"]);
        assert.deepEqual(fx.events,[]);
    }
});

test("a tentative weekday in the week after next stays in that week", async () => {
    for (const text of ["The week after next, maybe Wednesday.", "Maybe Wednesday the week after next.",
        "The week after next, may be Wednesday."]) {
        const fx = fixture(text, [], {async currentProposal(){return null;}});
        fx.input.today="2026-11-26";
        fx.input.state.lastDate="2026-12-01";
        assert.match((await consume(fx.input)).join(""), /time or time range.*Wednesday, December 9/);
        assert.equal(fx.saved.state.lastDate,"2026-12-09");
        assert.equal(fx.input.ai.calls,0);
        assert.deepEqual(fx.writes,[]);
    }
});

test("spoken Tuesday-or-Thursday corrections preserve the intended week without a model call", async () => {
    const unavailable = {async currentProposal(){return null;}, async search(){assert.fail("A date preference alone must not search");}};
    let state = {};
    for (const text of [
        "Actually, no. Tuesday... no. The the Tuesday or Thursday, the week after.",
        "Either Tuesday or Thursday after the next week.",
    ]) {
        const fx = fixture(text, [], unavailable);
        fx.input.today = "2026-11-26";
        fx.input.state = state;
        assert.match((await consume(fx.input)).join(""), /Tuesday, December 8 or Thursday, December 10/);
        state = fx.saved.state;
        assert.deepEqual(state.dateOptions, ["2026-12-08", "2026-12-10"]);
        assert.equal(fx.input.ai.calls, 0);
        assert.deepEqual(fx.writes, []);
    }
    const choice = fixture("Thursday works for me.", [], unavailable);
    choice.input.today = "2026-11-26";
    choice.input.state = state;
    assert.match((await consume(choice.input)).join(""), /time or time range.*Thursday, December 10/);
    assert.equal(choice.saved.state.lastDate, "2026-12-10");
});

test("a spoken weekday retains the week from the previous unanswered transcript", async () => {
    const fx = fixture("Maybe Wednesday.", [], {async currentProposal(){return null;}});
    fx.input.today = "2026-11-26";
    fx.input.history = [{role:"user",content:"The week after next."}];
    fx.input.state.preferredWeek = "2026-11-30";
    fx.input.state.dateOptions = ["2026-12-02"];
    assert.match((await consume(fx.input)).join(""), /time or time range.*Wednesday, December 9/);
    assert.equal(fx.saved.state.lastDate,"2026-12-09");
    assert.equal(fx.input.ai.calls,0);
    assert.deepEqual(fx.writes,[]);
});

test("spoken times search the exact hour after the weekday prompt", async () => {
    const previous = fixture("The week after next, may be Wednesday.", [], {async currentProposal(){return null;}});
    previous.input.today = "2026-11-26";
    const question = (await consume(previous.input)).join("");
    const patterns = [["Ten AM.",10,/10:00 AM/], ["ten a.m.",10,/10:00 AM/], ["10 a.m.",10,/10:00 AM/],
        ["Actually, could you check two p m instead?",14,/2:00 PM/]];
    for (const [phrase, hour, label] of patterns) {
        const offer = {...proposal, starts_at_local:`2026-12-09T${hour}:00:00-08:00`, ends_at_local:`2026-12-09T${hour+1}:00:00-08:00`};
        let searches = 0;
        const fx = fixture(phrase, [], {
            async currentProposal(){return null;},
            async search(query){
                searches++;
                assert.equal(query.date_from,"2026-12-09");
                assert.equal(query.date_to,"2026-12-09");
                assert.deepEqual(query.time_preferences,{not_before:`${hour}:00`,not_after:`${hour}:00`});
                return {candidates:[{...offer,candidate_id:"exact-wednesday"}]};
            },
            async prepare(){return offer;}
        });
        fx.input.today = previous.input.today;
        fx.input.state = previous.saved.state;
        fx.input.previousCompletedReply = question;
        const answer = (await consume(fx.input)).join("");
        assert.match(answer, /I can offer.*Wednesday, December 9, 2026.*Would you like me to book it\?/s);
        assert.match(answer, label);
        assert.equal(searches,1);
        assert.equal(fx.input.ai.calls,0);
        assert.deepEqual(fx.writes,[]);
    }
});

test("an explicit request to compare two dates searches those dates only and does not prepare a proposal", async () => {
    const requested = [];
    const fx = fixture("Show me both", [], {
        async currentProposal(){return null;},
        async search(query) {
            assert.equal(query.date_from,query.date_to);
            requested.push(query.date_from);
            const date=query.date_from;
            return {candidates:[{...proposal,candidate_id:date,starts_at_local:date+"T10:00:00-08:00",ends_at_local:date+"T11:00:00-08:00"}]};
        },
        async prepare(){assert.fail("Comparing dates must not prepare a proposal");}
    });
    fx.input.state.dateOptions=["2026-12-07","2026-12-11"];
    assert.match((await consume(fx.input)).join(""), /Monday, December 7.*Friday, December 11.*Nothing has been held/);
    assert.deepEqual(requested,["2026-12-07","2026-12-11"]);
    assert.equal(fx.input.ai.calls,0);
    assert.deepEqual(fx.writes,[]);
});

test("an unlisted time is checked directly on the date of the displayed openings", async () => {
    const openAtTwo={...proposal,candidate_id:"afternoon"};
    const fx=fixture("How about 2 PM instead?", [], {
        async currentProposal(){return null;},
        async activeRules(){return defaults;},
        async search(query){
            assert.equal(query.date_from,"2026-12-01");
            assert.equal(query.date_to,"2026-12-01");
            assert.deepEqual(query.time_preferences,{not_before:"14:00",not_after:"14:00"});
            return {candidates:[openAtTwo]};
        }
    });
    fx.input.state.choices=[{...proposal,candidate_id:"listed-morning",starts_at_local:"2026-12-01T09:00:00-08:00"}];
    fx.input.previousCompletedReply="Available cleanings: 1. Tuesday at 9. Which option would you like? Nothing has been held.";
    assert.match((await consume(fx.input)).join(""),/December 1, 2026, 2:00 PM.*Would you like me to book it/);
    assert.equal(fx.input.ai.calls,0);
    assert.deepEqual(fx.writes,[]);
});

test("a time after a multi-day list needs a date and keeps the numbered choices", async () => {
    const fx=fixture("Can you check 2 PM?", [], {async currentProposal(){return null;}});
    const choices=[
        {...proposal,candidate_id:"monday",starts_at_local:"2026-12-07T09:00:00-08:00"},
        {...proposal,candidate_id:"tuesday",starts_at_local:"2026-12-08T09:00:00-08:00"}
    ];
    fx.input.state.choices=choices;
    fx.input.previousCompletedReply="Available cleanings: 1. Monday at 9. 2. Tuesday at 9. Which option would you like? You can also ask me to check another time. Nothing has been held.";
    assert.equal((await consume(fx.input)).join(""),"Which day should I check for that time?");
    assert.deepEqual(fx.saved.state.choices,choices);
    assert.deepEqual(fx.saved.state.dateOptions,["2026-12-07","2026-12-08"]);
    assert.equal(fx.input.ai.calls,0);
    assert.deepEqual(fx.events,[]);
});

test("tentative assent retains the outstanding offer without creating an appointment", async () => {
    for (const text of ["Hmm, I might go with this one.", "ああどうしようかな", "こっちにしようかな。"]) {
        let invalidations=0;
        const fx=fixture(text, [], {async invalidate(){invalidations++;}});
        assert.match((await consume(fx.input)).join(""), /I haven't booked anything/);
        assert.equal(invalidations,0);
        assert.equal(fx.saved.proposal.proposal_id,proposal.proposal_id);
        assert.equal(fx.input.ai.calls,0);
        assert.deepEqual(fx.writes,[]);
    }
});

test("an inferred clock time for after work does not search without a user preference", async () => {
    const fx = fixture("What about after work next Friday?", [
        {intent:"search",dateFrom:"2026-12-11",notBefore:"16:00",notAfter:"17:00"}
    ], {async currentProposal(){return null;}});
    assert.equal((await consume(fx.input)).join(""), timeQuestion);
    assert.deepEqual(fx.events, []);
    assert.deepEqual(fx.writes, []);
});

test("the reported November 30 times retain the date through AM or PM clarification", async () => {
    for (const [text, period, expectOffer] of [["Nov 30 12:30", "PM", false], ["Nov 30, 10:30", "AM", true]]) {
        const first = fixture(text, [], { async currentProposal() { return null; } });
        first.input.today = "2026-11-26";
        const ask = (await consume(first.input)).join("");
        assert.equal(ask, "Did you mean AM or PM? For 2026-11-30, in Pacific time.");
        assert.deepEqual(first.events, []);
        const offer = {...proposal, starts_at_local:"2026-11-30T10:30:00-08:00", ends_at_local:"2026-11-30T11:30:00-08:00"};
        const next = fixture(period, [], {
            async currentProposal() { return null; },
            async activeRules() { return defaults; },
            async search(query) {
                assert.equal(query.date_from, "2026-11-30");
                assert.equal(query.date_to, "2026-11-30");
                assert.deepEqual(query.time_preferences, { not_before:"10:30", not_after:"10:30" });
                return { candidates:[{ ...offer, candidate_id:"monday" }] };
            },
            async prepare() { return offer; }
        });
        next.input.state = first.saved.state;
        next.input.previousCompletedReply = ask;
        const reply = (await consume(next.input)).join("");
        if (expectOffer) assert.match(reply, /Monday, November 30, 2026, 10:30 AM.*Would you like me to book/);
        else assert.match(reply, /outside the clinic's opening hours.*2026-11-30/);
        assert.equal(first.input.ai.calls + next.input.ai.calls, 0);
        assert.deepEqual(next.registrations, []);
        assert.deepEqual(next.writes, []);
    }
});

test("explicit times keep the clarified date and respect the morning, lunch and closing boundaries", async () => {
    const date = "2026-12-11";
    for (const text of ["7:30 AM", "午後七時半", "午前五時半", "5:30 PM", "正午", "12 AM"]) {
        const fx = fixture(text, [], { async currentProposal() { return null; }, async activeRules() { return defaults; } });
        fx.input.previousCompletedReply = "Did you mean AM or PM? For " + date + ", in Pacific time.";
        fx.input.state.lastDate = date;
        assert.match((await consume(fx.input)).join(""), /outside the clinic's opening hours.*2026-12-11/);
        assert.equal(fx.input.ai.calls, 0);
        assert.deepEqual(fx.events, []);
        assert.deepEqual(fx.writes, []);
    }
    for (const [text, localTime] of [["9 AM", "09:00"], ["午後一時", "13:00"]]) {
        const queries = [];
        const fx = fixture(text, [], {
            async currentProposal() { return null; },
            async activeRules() { return defaults; },
            async search(query) {
                queries.push(query);
                return { candidates: [] };
            }
        });
        fx.input.previousCompletedReply = "Did you mean AM or PM? For " + date + ", in Pacific time.";
        fx.input.state.lastDate = date;
        assert.match((await consume(fx.input)).join(""), /There is no opening/);
        assert.equal(fx.input.ai.calls, 0);
        assert.deepEqual(queries.map(query => [query.date_from, query.date_to, query.time_preferences]), [
            [date, date, { not_before: localTime, not_after: localTime }],
            [date, date, undefined]
        ]);
        assert.deepEqual(fx.writes, []);
    }
});

test("an AM or PM answer is applied to the previously requested time and date", async () => {
    for (const [time, period] of [["7:30", "AM"], ["5:30", "午後"], ["12", "p.m."]]) {
        const start = fixture("Friday the week after next at " + time, [], { async currentProposal() { return null; } });
        start.input.today = "2026-11-26";
        const question = (await consume(start.input)).join("");
        assert.equal(start.saved.state.pendingLocalTime, time);
        const followUp = fixture(period, [], { async currentProposal() { return null; }, async activeRules() { return defaults; } });
        followUp.input.state = start.saved.state;
        followUp.input.previousCompletedReply = question;
        assert.match((await consume(followUp.input)).join(""), /outside the clinic's opening hours.*2026-12-11/);
        assert.equal(followUp.input.ai.calls, 0);
        assert.deepEqual(followUp.events, []);
        assert.deepEqual(followUp.writes, []);
    }
});

test("dental policy renders only verified claims, clarifies once, and routes insufficient or conflicting sources to review", async () => {
    const claim = { claim_key: "window", statement: "Care membership affects the scheduling window.", source_refs: ["P1"] };
    const base = { assessment: "SUPPORTED", allowed_claims: [claim], blocked_claims: [],
        reason_codes: [], clarification_question: null, recommended_next_step: "answer_supported", booking_evidence_complete: false };
    const partial = { ...base, assessment: "PARTIAL",
        blocked_claims: [{ claim_key: "detail", reason_code: "NEEDS_DATE" }],
        clarification_question: "Which date are you asking about?", recommended_next_step: "clarify" };
    const conflict = { ...base, assessment: "CONFLICT", allowed_claims: [], recommended_next_step: "refresh_policy" };
    const unsupported = { ...base, assessment: "UNSUPPORTED", allowed_claims: [], recommended_next_step: "escalate" };
    const cases = [
        [base, "SUPPORTED", /Care membership affects.*Care member/, false, false],
        [partial, "PARTIAL", /only verify part.*Which date/, false, false],
        [partial, "PARTIAL", /mock staff-review ticket/, true, true],
        [unsupported, "UNSUPPORTED", /couldn't verify.*mock staff-review ticket/, true, false],
        [conflict, "CONFLICT", /sources disagree.*mock staff-review ticket/, true, false],
        [{ ...base, allowed_claims: [{ ...claim, source_refs: ["P99"] }] }, "UNSUPPORTED", /couldn't verify/, true, false],
        [{ ...base, allowed_claims: [{ ...claim, statement: "Your plan lets you book 90 days ahead." }] },
            "UNSUPPORTED", /couldn't verify/, true, false]
    ];
    for (const [result, assessment, reply, needsReview, previous] of cases) {
        const fx = fixture("Could you explain my scheduling benefits?", [{ intent:"policy", topic:"booking" }, result], {
            async escalate() { return { ticket_id: "ticket-owned", status: "pending_human_review" }; }
        });
        if (previous) fx.input.state.policyClarification = { topic: "booking", question: "Earlier question" };
        const output = (await consume(fx.input)).join("");
        assert.match(output, reply);
        assert.equal(fx.events.find(event => event.name === "retrieve_policy" && event.phase === "completed").summary.assessment, assessment);
        assert.equal(fx.events.some(event => event.name === "create_escalation_ticket"), needsReview);
        if (assessment === "UNSUPPORTED" || assessment === "CONFLICT") assert.doesNotMatch(output, /Care membership affects/);
        assert.deepEqual(fx.writes, []);
    }
});

test("the booking-window question uses current matching plan evidence without asking the model to copy the dates", async () => {
    const variants = [
        ["How far ahead can I book a cleaning?", "care_member", 30, "SUPPORTED", { intent:"escalate" }],
        ["What's the last date my membership lets me make a cleaning reservation for?", "care_member", 30, "SUPPORTED",
            { intent:"policy", topic:"booking", policyFocus:"booking_window" }],
        ["How many calendar days in advance can I schedule my routine cleaning?", "general", 21, "SUPPORTED", { intent:"policy", topic:"booking" }],
        ["How far ahead can I book a cleaning?", "care_member", 14, "CONFLICT", { intent:"affirm" }]
    ];
    for (const [question, plan, publishedDays, assessment, plannerReply] of variants) {
        const currentLatest = plan === "general" ? "2026-12-21" : "2026-12-30";
        const fx = fixture(question, [plannerReply], {
            async verify() {
                return { ...verified, membership: { effective_plan: plan },
                    booking_window: { ...verified.booking_window, latest_local_date_inclusive: currentLatest } };
            },
            async escalate() { return { ticket_id:"ticket-owned", status:"pending_human_review" }; }
        });
        const source = { ...passage,
            documentId: plan === "general" ? "POL-MEMBERSHIP-GENERAL-001" : "POL-MEMBERSHIP-CARE-001",
            heading: plan === "general" ? "Booking window and eligibility" : "Active membership and booking window",
            text: "An eligible patient may book through today's clinic-local date plus " + publishedDays + " calendar days, inclusive."
        };
        fx.input.retrieve = async (_question, chosenPlan, topic) => {
            assert.equal(chosenPlan, plan);
            assert.equal(topic, "plan");
            return [source];
        };
        const output = (await consume(fx.input)).join("");
        assert.equal(fx.input.ai.calls, 1);
        assert.equal(fx.events.find(event => event.name === "retrieve_policy" && event.phase === "completed").summary.assessment, assessment);
        if (assessment === "SUPPORTED") {
            assert.match(output, new RegExp("up to " + publishedDays + " calendar days ahead"));
            assert.ok(output.includes(source.documentId));
            assert.doesNotMatch(output, /ticket/);
        } else {
            assert.match(output, /sources disagree.*staff-review ticket/);
            assert.doesNotMatch(output, /days ahead/);
        }
        assert.deepEqual(fx.writes, []);
    }
});

test("plain English saved appointment questions read the saved appointment without a model or mutation", async () => {
    for (const text of ["When is my appointment?", "What is my appointment time?", "What time is my appointment?", "Can you look up my booking?"]) {
        const fx = fixture(text, [], {
            async currentProposal(){return null;},
            async appointments(){return {appointments:[{...proposal,appointment_id:"appointment-saved"}]};}
        });
        assert.match((await consume(fx.input)).join(""), /December 1.*2:00 PM.*appointment-saved/);
        assert.equal(fx.input.ai.calls,0);
        assert.deepEqual(fx.writes, []);
    }
});

test("a saved-booking change is explicitly referred to reception without a new action", async () => {
    const fx = fixture("Could you move my existing reservation?", [{ intent: "boundary", boundaryReason: "appointment_change" }]);
    assert.match((await consume(fx.input)).join(""), /can't change or cancel.*contact reception.*No appointment was created or changed/i);
    assert.deepEqual(fx.events, []);
    assert.deepEqual(fx.writes, []);
});
test("after a saved booking, reassurance checks the receipt and other openings search its date", async () => {
    const changes={async currentProposal(){return null;},async recentOperations(){return [{operation_id:"original",status:"succeeded"}];}};
    const reassurance=fixture("Are you sure?", [], changes);
    assert.match((await consume(reassurance.input)).join(""), /December 1.*appointment-saved/);
    assert.deepEqual(reassurance.writes,[]);
    const openings=fixture("Do you have any other openings?", [], {
        ...changes,
        async search(query){
            assert.equal(query.date_from,"2026-12-01");
            return {candidates:[{...proposal,candidate_id:"other-1"},{...proposal,candidate_id:"other-2",starts_at_local:"2026-12-01T16:00:00-08:00"}]};
        }
    });
    assert.match((await consume(openings.input)).join(""), /Available cleanings:/);
    assert.deepEqual(openings.writes,[]);
});

test("an exact offer accepts a short yes and asks for confirmation again after an ambiguous next", async () => {
    const request=fixture("book Dec 1 2pm",[],{async currentProposal(){return null;}});
    const offer=(await consume(request.input)).join("");
    for (const word of ["Yes.","Please, yes.","Next.","Not next."]) {
        const fx=fixture(word,[]);
        fx.input.previousCompletedReply=offer;
        fx.input.previousCompletedOffer=completedOffer;
        fx.input.history=[{role:"assistant",content:offer}];
        const reply=(await consume(fx.input)).join("");
        if (/next/i.test(word)) {
            assert.match(reply,/current offer.*Yes, please book it.*Would you like me to book it\?/);
            assert.deepEqual(fx.writes,[]);
        } else {
            assert.match(reply,/appointment-saved/);
            assert.deepEqual(fx.writes,["op-owned"]);
        }
    }
});
test("a time replacement after confirmation refers to reception without searching or writing", async () => {
    for (const text of ["I want 11:00 am instead", "I want to switch to 11:00 am instead", "Could you move it to 11 AM?"]) {
        const fx = fixture(text, [], {
            async currentProposal(){return null;},
            async recentOperations(){return [{operation_id:"original",status:"succeeded"}];},
            async search(){assert.fail("A saved booking change must not search for another opening");}
        });
        const reply = (await consume(fx.input)).join("");
        assert.match(reply, /contact reception.*saved appointment is unchanged/i);
        assert.equal(fx.input.ai.calls, 0);
        assert.deepEqual(fx.events, []);
        assert.deepEqual(fx.writes, []);
    }
});
test("a mixed request sends the saved booking change to reception and only searches for a new opening", async () => {
    const fx = fixture("Could you move my saved cleaning, and what openings do you have for a new cleaning tomorrow?",
        [{ intent: "search", mixedBoundary: true, boundaryReason: "appointment_change", dateFrom: "2026-12-01" }], {
            async currentProposal() { return null; },
            async search() { return { candidates: [
                { ...proposal, candidate_id: "one" },
                { ...proposal, candidate_id: "two", starts_at_local: "2026-12-01T15:00:00-08:00", ends_at_local: "2026-12-01T16:00:00-08:00" }
            ] }; }
        });
    const reply = (await consume(fx.input)).join("");
    assert.match(reply, /contact reception.*Available cleanings:/);
    assert.deepEqual(fx.events.filter(event => event.phase === "completed").map(event => event.name),
        ["verify_patient_context", "retrieve_policy", "search_availability"]);
    assert.deepEqual(fx.registrations, []);
    assert.deepEqual(fx.writes, []);
});

test("an explicit independent search reaches the model without the saved booking change", async () => {
    const change = "Could you move my already-booked cleaning to a different day";
    const search = "tell me what openings you have for a new routine cleaning on December 2?";
    const cases = [
        [change + ", and separately " + search, search, { intent: "search", dateFrom: "2026-12-02" }, true],
        [change + ", and separately " + search, search, { intent: "affirm" }, false],
        ["Could you move my already-booked cleaning to your next opening?", undefined,
            { intent: "boundary", boundaryReason: "appointment_change" }, false]
    ];
    for (const [text, expectedModelText, planner, canSearch] of cases) {
        const fx = fixture(text, [planner], {
            async currentProposal() { return null; },
            async search(query) { assert.equal(query.date_from, "2026-12-02"); return { candidates: [] }; }
        });
        const run = fx.input.ai.run;
        fx.input.ai.run = (model, input) => {
            const data = JSON.parse(input.messages.find(message => message.role === "user").content);
            assert.equal(data.text, expectedModelText ?? text);
            return run(model, input);
        };
        assert.match((await consume(fx.input)).join(""), /contact reception/);
        assert.equal(fx.events.some(event => event.name === "search_availability"), canSearch);
        assert.deepEqual(fx.registrations, []);
        assert.deepEqual(fx.writes, []);
    }
});
test("planner fails closed on malformed, out-of-schema or ambiguous confirmation output",()=>{
    for(const output of [{intent:"search",patient_id:"foreign"},{intent:"affirm",notBefore:"14:00"},{intent:"search",dateFrom:"2026-02-30"},{intent:"search",option:0},
        {intent:"confirm",policyFocus:"booking_window"},{intent:"policy",policyFocus:"booking_window",mixedBoundary:true},
        {intent:"policy",policyFocus:"booking_window",dateFrom:"2026-12-10"}])
        assert.equal(parseIntent(JSON.stringify(output)).intent,"clarify");
});
test("recorded search encodings normalize only equivalent clinic-local start times",()=>{
    const base={intent:"search",dateFrom:"2026-12-02",dateTo:"2026-12-02",notBefore:"14:00",notAfter:"14:00"};
    for(const value of ["14:00:00","2026-12-02T14:00:00-08:00","2026-12-02T14:00","2026-12-02T14:00:00"])
        assert.deepEqual(parseIntent(JSON.stringify({...base,notBefore:value,notAfter:value})),base);
    assert.deepEqual(parseIntent("```json\n"+JSON.stringify(base)+"\n```"),base);
    for(const value of ["2026-12-10T14:00:00-08:00","2026-12-02T14:00:00-05:00","14:00:32","2026-12-03T14:00","2026-12-02T24:00","2026-12-02T14:00:01"])
        assert.equal(parseIntent(JSON.stringify({...base,notBefore:value})).intent,"clarify");
    assert.equal(parseIntent('```json\n{"intent":"affirm"}\n```').intent,"clarify");
});
test("restated dates and feedback about repetition recover the exact slot after a different week",async()=>{
    const restatements=["No. No. No. The the December second, two PM, please.",
        "I I want I want to make appointment on December second, two PM.","I set I set December second two PM."];
    for(const text of [...restatements,"You are repeating."]){
        const queries=[];
        const fx=fixture(text,[],{async currentProposal(){return null;},async search(q){queries.push(q);return {candidates:[]};}});
        fx.input.history=[{role:"user",content:restatements[1]},{role:"assistant",content:"Would you like to check cleaning times?"}];
        fx.input.state.lastDate="2026-12-10";
        fx.input.resolvedIntent={intent:"escalate",topic:"scope"};
        await consume(fx.input);
        assert.deepEqual(queries.map(q=>[q.date_from,q.date_to,q.time_preferences]),[["2026-12-02","2026-12-02",{not_before:"14:00",not_after:"14:00"}]],text);
        assert.ok(!fx.events.some(e=>["confirm_booking","create_escalation_ticket"].includes(e.name)));
    }
    const ambiguous=fixture("Oh, okay. Actually, um, December second two... three AM, please.",[]);
    assert.match((await consume(ambiguous.input)).join(""),/What time.*December 2/);
    const noDate=fixture("You are repeating.",[]);
    assert.match((await consume(noDate.input)).join(""),/Which appointment date and start time/);
});
test("real tool boundaries stream verified policy before the searched and prepared mock offer",async()=>{
    const fx=fixture("Can I get my routine cleaning tomorrow afternoon at two?",[{intent:"search",dateFrom:"2026-12-01",notBefore:"14:00",notAfter:"14:00"}],{async currentProposal(){return null;}});
    const stream=dentalConversation(fx.input);
    const first=await stream.next();
    assert.match(first.value,/2026-12-30/);
    assert.deepEqual(fx.events.filter(e=>e.phase==="completed").map(e=>e.name),["verify_patient_context","retrieve_policy"]);
    let tail="";for await (const part of stream)tail+=part;
    assert.match(tail,/2:00 PM to 3:00 PM PST/);assert.match(tail,/No appointment is held/);
    assert.deepEqual(fx.events.filter(e=>e.phase==="completed").map(e=>e.name),["verify_patient_context","retrieve_policy","search_availability","prepare_booking"]);
    assert.equal(fx.writes.length,0);assert.equal(fx.saved.proposal.proposal_revision,2);
});
test("affirmation requires independent exact-event verification, a registered handle and authoritative readback",async()=>{
    const fx=fixture("That works for me. Please go ahead.",[{intent:"affirm"},decision]);
    fx.input.previousCompletedOffer=completedOffer;
    const reply=(await consume(fx.input)).join("");
    assert.match(reply,/appointment-saved/);assert.equal(fx.input.ai.calls,2);
    assert.deepEqual(fx.registrations,["op-owned"]);assert.deepEqual(fx.writes,["op-owned"]);
    assert.deepEqual(fx.events.filter(e=>e.phase==="completed").map(e=>e.name),["verify_patient_context","retrieve_policy","confirm_booking","get_operation_status"]);
});
test("short time-first bookings retain the date while asking for AM or PM", async () => {
    for (const [text,clock] of [["book 9:30 on Dec 1","9:30"],["let's book 11:30 on Dec 1","11:30"]]) {
        const fx = fixture(text, [], {async currentProposal(){return null;}});
        assert.match((await consume(fx.input)).join(""), /Did you mean AM or PM\? For 2026-12-01/);
        assert.equal(fx.saved.state.pendingLocalTime,clock);
        assert.deepEqual(fx.writes, []);
    }
    const explicit = fixture("let’s book 11:30 a.m. on Dec 1", [], {
        async currentProposal(){return null;},
        async search(query){
            assert.equal(query.date_from,"2026-12-01");
            return {candidates:query.time_preferences?.not_before==="11:30" ? [] : [{...proposal,candidate_id:"alternative"}]};
        }
    });
    assert.match((await consume(explicit.input)).join(""), /Your requested time is unavailable.*Other openings on the same date/);
    assert.equal(explicit.input.ai.calls,0);
    assert.deepEqual(explicit.writes, []);
});

test("a short booking request checks the requested slot, and yes alone confirms only a completed offer", async () => {
    const morning = {...proposal, starts_at_local:"2026-12-01T11:00:00-08:00", ends_at_local:"2026-12-01T12:00:00-08:00"};
    const request = fixture("book Dec 1 11am", [], {
        async currentProposal(){return null;},
        async search(query){
            assert.equal(query.date_from, "2026-12-01");
            assert.equal(query.date_to, "2026-12-01");
            assert.deepEqual(query.time_preferences, {not_before:"11:00", not_after:"11:00"});
            return {candidates:[{...morning, candidate_id:"morning"}]};
        },
        async prepare(candidate){assert.equal(candidate, "morning"); return morning;}
    });
    request.input.today = "2026-11-26";
    const offer = (await consume(request.input)).join("");
    assert.match(offer, /Tuesday, December 1, 2026, 11:00 AM to 12:00 PM PST.*Would you like me to book it\?$/);
    assert.deepEqual(request.writes, []);

    const confirmation = fixture("yes", [], {
        async currentProposal(){return morning;},
        async status(){return {status:"succeeded",appointment_id:"appointment-saved",appointment_summary:morning};}
    });
    confirmation.input.previousCompletedReply = offer;
    confirmation.input.previousCompletedOffer = completedOffer;
    confirmation.input.history = [{role:"assistant", content:offer}];
    assert.match((await consume(confirmation.input)).join(""), /11:00 AM.*appointment-saved/);
    assert.deepEqual(confirmation.writes, ["op-owned"]);

    const noOffer = fixture("yes", [], {async currentProposal(){return null;}});
    noOffer.input.previousCompletedReply = "Would you like to check cleaning times, review your booking window, or look up your saved appointment?";
    noOffer.input.history = [{role:"assistant", content:noOffer.input.previousCompletedReply}];
    assert.match((await consume(noOffer.input)).join(""), /haven't offered a specific appointment yet/);
    assert.deepEqual(noOffer.writes, []);
    assert.equal(request.input.ai.calls + confirmation.input.ai.calls + noOffer.input.ai.calls, 0);
});

test("exact consent to the last completed offer confirms once without either Qwen call", async () => {
    const offer = fixture("Can I get my routine cleaning tomorrow afternoon at two?",
        [{intent:"search",dateFrom:"2026-12-01",notBefore:"14:00",notAfter:"14:00"}],
        {async currentProposal(){return null;}});
    const reply = (await consume(offer.input)).join("");
    assert.match(reply, /Would you like me to book it\?$/);
    const savedOffer = {role:"assistant", content:reply};
    for (const text of ["Yes. Book it.", "book it.", "bookit", "Yes. And book it."]) {
        const spoken = fixture(text, []);
        spoken.input.previousCompletedOffer = completedOffer;
        spoken.input.resolvedIntent = {intent:"clarify",question:"request"};
        assert.match((await consume(spoken.input)).join(""), /appointment-saved/);
        assert.deepEqual(spoken.writes, ["op-owned"]);
        const unselected = fixture(text, [], {async currentProposal(){return null;}});
        assert.match((await consume(unselected.input)).join(""), /haven't offered/);
        assert.deepEqual(unselected.writes, []);
    }
    const fx = fixture("Yes, please book it.", []);
    fx.input.previousCompletedReply = "I found a time for you. Shall I reserve that cleaning?";
    fx.input.history = [{role:"assistant",content:fx.input.previousCompletedReply}];
    fx.input.previousCompletedOffer = completedOffer;
    assert.match((await consume(fx.input)).join(""), /appointment-saved/);
    assert.equal(fx.input.ai.calls, 0);
    assert.deepEqual(fx.writes, ["op-owned"]);
    assert.deepEqual(fx.events.filter(e => e.phase === "completed").map(e => e.name),
        ["verify_patient_context", "retrieve_policy", "confirm_booking", "get_operation_status"]);

    for (const [text, history] of [
        ["Yes, please book it?", [savedOffer]],
        ["Yes, please book it, if it's free.", [savedOffer]],
    ]) {
        const guarded = fixture(text, [{intent:"clarify", question:"date"}]);
        guarded.input.previousCompletedReply = reply;
        guarded.input.history = history;
        await consume(guarded.input);
        assert.equal(guarded.input.ai.calls, 1);
        assert.deepEqual(guarded.writes, []);
    }
    for (const previous of [undefined, {...completedOffer,revision:1}, {...completedOffer,proposalId:"another-proposal"}]) {
        const stale = fixture("Yes, please book it.", []);
        stale.input.previousCompletedReply = reply;
        stale.input.previousCompletedOffer = previous;
        assert.match((await consume(stale.input)).join(""), /review this appointment before confirming/);
        assert.equal(stale.input.ai.calls, 0);
        assert.deepEqual(stale.writes, []);
    }
});
test("a planner outage keeps ambiguous input read-only and never plans bound consent",async()=>{
    let calls=0;
    const offline=async()=>{calls++;throw new DOMException("Planner offline","TimeoutError");};
    const ambiguous=fixture("Booking.",[]);
    ambiguous.input.previousCompletedOffer=completedOffer;
    ambiguous.input.resolveIntent=offline;
    assert.match((await consume(ambiguous.input)).join(""),/current offer.*2:00 PM.*Would you like me to book it/s);
    assert.equal(calls,1);assert.deepEqual(ambiguous.writes,[]);
    assert.equal(ambiguous.saved.proposal.proposal_id,completedOffer.proposalId);
    assert.equal(ambiguous.saved.proposal.proposal_revision,completedOffer.revision);

    for (const previous of [undefined,{...completedOffer,revision:completedOffer.revision-1},completedOffer]) {
        const confirmation=fixture("Yes, book it",[]);
        confirmation.input.previousCompletedOffer=previous;
        confirmation.input.resolveIntent=offline;
        await consume(confirmation.input);
        assert.equal(calls,1);
        assert.equal(confirmation.writes.length,previous===completedOffer?1:0);
    }
});
test("ambiguous verification re-presents the same slot; the next clear confirmation saves it only once",async()=>{
    const nine={...proposal,starts_at_local:"2026-12-02T09:00:00-08:00",ends_at_local:"2026-12-02T10:00:00-08:00"};
    let current=nine, writes=0, lastOperation;
    const store={
        async currentProposal(){return current;},
        async invalidate(){current=null;},
        async confirm(){writes++;current=null;lastOperation="op-owned";return {operation_status:"succeeded"};},
        async status(){return {status:"succeeded",appointment_id:"appointment-saved",appointment_summary:{...nine,appointment_id:"appointment-saved"}};},
        async recentOperations(){return lastOperation?[{operation_id:lastOperation,status:"succeeded"}]:[];}
    };
    const first=fixture("Booking.",[{...decision,decision:"AMBIGUOUS",reason_code:"UNCLEAR",clarification_question:"Do you want me to book this time?"}],store);
    first.input.resolvedIntent={intent:"affirm"};first.input.previousCompletedOffer=completedOffer;
    const review=(await consume(first.input)).join("");
    assert.match(review,/December 2.*9:00 AM.*Would you like me to book it/s);
    assert.equal(first.saved.proposal,nine);assert.deepEqual(first.registrations,[]);assert.equal(writes,0);
    const second=fixture("Book it.",[],store);
    second.input.previousCompletedOffer={requestId:"review",proposalId:first.saved.proposal.proposal_id,revision:first.saved.proposal.proposal_revision};
    assert.match((await consume(second.input)).join(""),/9:00 AM.*appointment-saved/s);assert.equal(writes,1);
    const third=fixture("Yes. Book it.",[],store);third.input.state=second.saved.state;
    assert.match((await consume(third.input)).join(""),/9:00 AM/);assert.equal(writes,1);
});
test("a misclassified amendment, stale verifier echo or quoted assent cannot execute a booking",async()=>{
    for(const [text,results] of [
        ["Yes, but change that to tomorrow.",[{intent:"affirm"}]],
        ["She said “yes” earlier.",[{intent:"affirm"}]],
        ["Thank you.",[{intent:"affirm"}]],
        ["I don’t want that appointment.",[{intent:"affirm"}]],
        ["Please book that.",[{intent:"affirm"},{...decision,proposal_revision:1}]]
    ]){
        const fx=fixture(text,results);fx.input.previousCompletedOffer=completedOffer;await consume(fx.input);
        assert.deepEqual(fx.writes,[]);assert.deepEqual(fx.registrations,[]);
    }
    assert.equal(await verifyProposalConsent(mockAI(),"final-owned","I don't want that time",proposal,new AbortController().signal),"unconfirmed");
});
test("a lost slot reports the attempted time and the result of this confirmation",async()=>{
    for(const outcome of ["failed","succeeded","unknown"]) {
        const fx=fixture("Yes. Book it.",[],{
            async confirm(){throw new DentalError("SLOT_UNAVAILABLE");},
            async status(){return outcome==="succeeded"
                ? {status:outcome,appointment_id:"appointment-saved",appointment_summary:proposal}
                : {status:outcome,error_code:"SLOT_UNAVAILABLE",unavailable_start:proposal.starts_at_local};}
        });
        fx.input.previousCompletedOffer=completedOffer;
        const reply=(await consume(fx.input)).join("");
        if(outcome==="failed") assert.match(reply,/December 1.*2:00 PM PST.*opening is no longer available.*didn't add an appointment in this conversation/);
        if(outcome==="succeeded") assert.match(reply,/is booked.*appointment-saved/);
        if(outcome==="unknown") assert.match(reply,/still unverified/);
        assert.equal(fx.events.filter(e=>e.name==="confirm_booking"&&e.phase==="start").length,1);
    }
});
test("a lost effect reply resolves against the registered operation without repeating it",async()=>{
    let effects=0;
    const fx=fixture("Yes, please book it.",[{intent:"affirm"},decision],{async confirm(){effects++;throw Error("Injected lost reply");}});
    fx.input.previousCompletedOffer=completedOffer;
    assert.match((await consume(fx.input)).join(""),/appointment-saved/);
    assert.equal(effects,1);
    assert.ok(fx.events.some(e=>e.name==="confirm_booking"&&e.phase==="failed"));
    assert.ok(fx.events.some(e=>e.name==="get_operation_status"&&e.phase==="completed"));
});
test("dental diagnostic trace keeps static instructions and removes raw patient context and embedding input",()=>{
    const trace=dentalTrace({messages:[{role:"system",content:"Select a supported scheduling intent."},{role:"user",content:'{"text":"private user text","event":"event-owned"}'}]});
    assert.match(JSON.stringify(trace),/scheduling intent/);
    assert.doesNotMatch(JSON.stringify(trace),/private user text|event-owned/);
    assert.doesNotMatch(JSON.stringify(dentalTrace({text:["patient name and details"]})),/patient name/);
});

test("uncertain original operation produces an owned linked handoff and never redispatches on retry",async()=>{
    const calls=[];
    const fx=fixture("Try booking it again now.",[],{
        async recentOperations(){return [{operation_id:"original",status:"in_progress"}];},
        async status(id){calls.push(["status",id]);return {status:"in_progress"};},
        async escalate(reason,event,operation){calls.push([reason,event,operation]);return {ticket_id:"ticket-owned",status:"pending_human_review"};}
    });
    const reply=(await consume(fx.input)).join("");
    assert.match(reply,/still unverified/);assert.match(reply,/ticket-owned/);
    assert.deepEqual(calls,[["status","original"],["OPERATION_OUTCOME_UNKNOWN","final-owned","original"]]);
    assert.deepEqual(fx.writes,[]);assert.deepEqual(fx.registrations,[]);assert.equal(fx.saved.failure,"outcome_unknown");
    fx.input.store.escalate=async()=>{throw Error("Injected ticket failure");};
    assert.match((await consume(fx.input)).join(""),/could not verify a saved staff-review ticket/);
});
test("an unavailable exact time triggers one bounded alternative search and waits for a choice",async()=>{
    const queries=[];
    const fx=fixture("Any cleaning tomorrow at noon?",[{intent:"search",dateFrom:"2026-12-01",notBefore:"12:00",notAfter:"12:00"}],{
        async currentProposal(){return null;},async search(q){queries.push(q);return {candidates:q.time_preferences?[]:[{...proposal,candidate_id:"other"}]};}
    });
    const response=(await consume(fx.input)).join("");
    assert.match(response,/Other openings on the same date/);assert.equal(queries.length,2);
    assert.equal(queries[1].date_from,queries[0].date_from);
    assert.equal(fx.saved.state.choices[0].candidate_id,"other");
    assert.ok(!fx.events.some(e=>e.name==="prepare_booking"||e.name==="confirm_booking"));
});
for (const [request,date] of [
    ["Can I book a cleaning on December ninth at ten AM or two PM?", "2026-12-09"],
    ["I want to schedule December ninth at ten AM or two PM.", "2026-12-09"],
    ["I wanna schedule cleaning on December sixteenth at ten AM or two PM.", "2026-12-16"],
]) test(request + " checks only the requested starts and reports missing slots",async()=>{
    for(const available of [[],["10:00"],["14:00"],["10:00","14:00"]]){
        const queries=[];
        const fx=fixture(request,[],{
            async currentProposal(){return null;},
            async search(q){
                const t=q.time_preferences.not_before;
                assert.equal(q.time_preferences.not_after,t);
                assert.equal(q.date_from,date);assert.equal(q.date_to,q.date_from);
                queries.push(t);
                return {candidates:available.includes(t)?[{...proposal,candidate_id:t,starts_at_local:date+"T"+t+":00-08:00",ends_at_local:date+"T"+(t==="10:00"?"11":"15")+":00:00-08:00"}]:[]};
            }
        });
        fx.input.resolvedIntent={intent:"search",dateFrom:date,notBefore:"10:00",notAfter:"14:00"};
        const reply=(await consume(fx.input)).join("");
        assert.deepEqual(queries,["10:00","14:00"]);
        assert.doesNotMatch(reply,/10:30 AM/);
        assert.deepEqual(fx.saved.state.choices.map(c=>c.candidate_id),available);
        for(const [clock,label] of [["10:00","10:00 AM"],["14:00","2:00 PM"]]){
            if(!available.includes(clock)) assert.ok(reply.split("on Wednesday")[0].includes(label));
        }
    }
});

test("option two transcript variants select the second listed candidate and still request confirmation", async () => {
    for (const text of ["option two", "option to", "option too", "I'll take option to book it."]) {
        const fx = fixture(text, [], {
            async currentProposal() { return null; },
            async prepare(candidate) { assert.equal(candidate, "afternoon"); return proposal; }
        });
        fx.input.state.choices = ["morning", "afternoon"].map(candidate_id => ({...proposal, candidate_id}));
        fx.input.previousCompletedReply = "Available cleanings: 1. 10 AM. 2. 2 PM. Which option would you like? You can also ask me to check another time. Nothing has been held.";
        fx.input.history = [{role:"assistant", content:fx.input.previousCompletedReply}];
        assert.match((await consume(fx.input)).join(""), /2:00 PM.*Would you like me to book it/);
        assert.deepEqual(fx.writes, []);
    }
});
