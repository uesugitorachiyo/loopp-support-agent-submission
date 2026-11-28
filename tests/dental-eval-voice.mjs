import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

// Run by dental-eval-browser.mjs --voice against its newly created isolated local Worker.
export async function checkDentalVoice(origin,code) {
    assert.equal(new URL(origin).hostname,"127.0.0.1");
    const login=await fetch(origin+"/api/login",{method:"POST",headers:{Origin:origin},body:code});
    assert.equal(login.status,200);
    const {id}=await login.json();
    const socket=new WebSocket(origin.replace("http:","ws:")+"/agents/my-voice-agent/"+id,{headers:{Origin:origin,Cookie:login.headers.get("Set-Cookie").split(";")[0]}});
    const events=[];
    socket.on("message",(data,binary)=>{
        if(binary) {events.push({type:"audio_bytes",length:data.length});return;}
        try {events.push(JSON.parse(data.toString()));} catch {}
    });
    const send=(message)=>socket.send(JSON.stringify(message));
    const fixture=(action,text)=>send({type:"dental_fixture_voice",action,text});
    async function until(label,check,from=0) {
        const deadline=Date.now()+7500;
        do {
            const result=events.slice(from).find(check);
            if(result)return result;
            await sleep(10);
        } while(Date.now()<deadline);
        const recent=events.slice(from).findLast(e=>e.type==="history")?.messages?.slice(-2);
        throw Error("Offline voice fixture timed out at "+label+" (recent events: "+events.slice(-12).map(e=>e.type+(e.status?"."+e.status:"")).join(", ")+"); latest test messages: "+JSON.stringify(recent));
    }
    async function counts() {
        const from=events.length;fixture("check");
        return until("D1 readback",e=>e.type==="dental_fixture_counts",from);
    }
    async function planner(action="planner_status") {
        const from=events.length;fixture(action);
        return until("fixture planner state",e=>e.type==="dental_fixture_planner",from);
    }
    async function chat(text,requestId=crypto.randomUUID()) {
        const from=events.length;
        send({type:"text_message",requestId,text});
        const h=await until("chat reply: "+text,e=>e.type==="history" && e.messages.some(m=>m.requestId===requestId&&m.role==="assistant"),from);
        return h.messages.find(m=>m.requestId===requestId&&m.role==="assistant").content;
    }
    const historyWith=(expected)=>(e)=>e.type==="history"&&e.messages.some(m=>m.role==="assistant"&&expected.test(m.content));
    try {
        await until("authenticated room",e=>e.type==="history");
        if(process.argv.includes("--chat-consent")) {
            const list=await chat("Can you find a routine cleaning next week?");
            assert.match(list,/Available cleanings/i);
            assert.match(await chat("Book it."),/Available cleanings/i);
            assert.equal((await counts()).appointments,0);
            assert.match(await chat("Option 1"),/December 7.*9:00 AM/is);
            assert.match(await chat("Booking."),/haven't booked anything.*December 7.*9:00 AM/is);
            assert.equal((await counts()).appointments,0);
            assert.match(await chat("Actually, make it ten in the morning instead."),/10:00 AM/i);
            assert.equal((await counts()).appointments,0);
            assert.match(await chat("Yes, book the earlier offer on December seventh at nine."),/haven't booked anything.*10:00 AM/is);
            assert.equal((await counts()).appointments,0);
            const baseline=await planner("disable_planner");
            assert.equal(baseline.blocked,true);assert.ok(baseline.calls>0);
            const requestId=crypto.randomUUID();
            const saved=await chat("Yes, book it.",requestId);
            assert.match(saved,/is booked for.*10:00 AM.*appointment_/is);
            assert.equal((await counts()).appointments,1);
            assert.equal(await chat("Yes, book it.",requestId),saved);
            assert.equal((await counts()).appointments,1);
            assert.equal((await planner()).calls,baseline.calls);
            console.log("PASS chat: early assent, selection, ambiguity and revision saved zero; planner offline; exact assent and redelivery one booking and one reference; zero planner calls.");
            return;
        }
        assert.match(await chat("Can you find a routine cleaning next week?"),/Available cleanings/i);
        const beforeCall=events.length;send({type:"start_call"});
        const callWindow=await until("five-minute call window",e=>e.type==="voice_call_window",beforeCall);
        assert.equal(callWindow.durationMs,300_000);
        await until("voice greeting",e=>e.type==="voice_greeting",beforeCall);
        await until("greeting audio",e=>e.type==="audio_bytes",beforeCall);
        await until("greeting finished",e=>e.type==="status"&&e.status==="listening",beforeCall);
        const early=events.length;
        fixture("start");fixture("final","Book it.");
        await until("voice assent before selection re-lists choices",e=>e.type==="history" && e.messages.at(-1)?.source==="voice" && /Available cleanings/i.test(e.messages.at(-1)?.content),early);
        assert.equal((await counts()).appointments,0);
        const requested=events.length;
        fixture("start");fixture("final","Can I book a routine cleaning on December 1 at 2 pm?");
        await until("voice proposal",historyWith(/offer a 60-minute routine cleaning.*2:00 PM/),requested);
        const beforeExplanation=events.length;
        fixture("arm");fixture("start");fixture("final","Explain the current option before I decide.");
        await until("active synthesis",e=>e.type==="dental_fixture_audio_gate",beforeExplanation);
        await until("first explanation audio",e=>e.type==="audio_bytes",beforeExplanation);
        socket.send(Buffer.alloc(640));
        const beforeBarge=events.length;fixture("start");
        await until("SDK playback interruption",e=>e.type==="playback_interrupt",beforeBarge);
        fixture("interim","Yes, book that appointment.");
        await until("interim",e=>e.type==="transcript_interim"&&e.text==="Yes, book that appointment.",beforeBarge);
        assert.equal((await counts()).appointments,0);
        assert.ok(!events.some(e=>e.type==="tool_event"&&e.name==="confirm_booking"));
        fixture("final","Yes.");
        const review=await until("interrupted offer needs fresh review",historyWith(/Please review this appointment before confirming/),beforeBarge);
        assert.ok(review.turns.some(t=>t.source==="voice"&&t.status==="interrupted"));
        assert.equal((await counts()).appointments,0);
        assert.ok(!events.some(e=>e.type==="tool_event"&&e.name==="confirm_booking"));
        const beforeRevision=events.length;
        fixture("start");fixture("final","Thursday at 10 a.m.");
        const revised=await until("revised Thursday voice proposal",historyWith(/offer a 60-minute routine cleaning.*Thursday, December 3.*10:00 AM/),beforeRevision);
        assert.ok(revised.turns.some(t=>t.source==="voice"&&t.status==="interrupted"));
        assert.ok(revised.messages.some(m=>m.role==="user"&&m.source==="chat"));
        assert.equal((await counts()).appointments,0);
        const obsolete=events.length;
        fixture("start");fixture("final","Yes, book the earlier offer on December first at two PM.");
        await until("stale voice assent does not commit",historyWith(/haven't booked anything.*Thursday, December 3.*10:00 AM/is),obsolete);
        assert.equal((await counts()).appointments,0);
        const originalStart=events.length;
        fixture("start");fixture("final","Booking.");
        await until("ambiguous voice reply retains revised offer",e=>e.type==="history"&&e.messages.at(-2)?.content==="Booking."&&/haven't booked anything.*Thursday, December 3.*10:00 AM/is.test(e.messages.at(-1)?.content),originalStart);
        assert.equal((await counts()).appointments,0);
        const baseline=await planner("disable_planner");
        assert.equal(baseline.blocked,true);assert.ok(baseline.calls>0);
        const beforeConfirm=events.length;fixture("hold_next_clip");fixture("start");fixture("final","Yes, book it.");
        const confirm=await until("accepted confirmation",e=>e.type==="turn_ack"&&e.source==="voice",beforeConfirm);
        await until("confirmation synthesis held",e=>e.type==="dental_fixture_audio_gate",beforeConfirm);
        fixture("disconnect");
        await until("speech disconnect while processing",e=>e.type==="voice_input_lost",beforeConfirm);
        fixture("release_clip");
        const receipt=await until("saved revised appointment",historyWith(/is booked for.*Thursday, December 3.*10:00 AM.*appointment_/),beforeConfirm);
        assert.ok(receipt.messages.some(m=>m.source==="voice"&&m.role==="user"&&m.content==="Yes, book it."));

        assert.ok(!events.some(e=>e.type==="observability"||e.type==="operator_turn_result"));
        const readTurn=async grant=>{
            const nonce=crypto.randomUUID();
            send({type:"operator_turn",nonce,requestId:confirm.requestId,...grant});
            return until("operator read",e=>e.nonce===nonce);
        };
        const trace=(await readTurn({})).turn;
        assert.equal(trace.requestId,confirm.requestId);
        assert.ok(!trace.calls.some(call=>/qwen|deepseek/.test(call.model)));
        assert.equal((await planner()).calls,baseline.calls);
        const after=await counts();
        assert.equal(after.starts,1);assert.ok(after.frames>=1);assert.equal(after.appointments,1);
        assert.equal(events.filter(e=>e.type==="tool_event"&&e.name==="confirm_booking"&&e.phase==="start").length,1);
        assert.ok(!events.slice(beforeConfirm).some(e=>e.code==="stt_connection_lost"),"An accepted turn must finish before ending the call");
        send({type:"end_call"});
        await until("explicit end",e=>e.type==="status"&&e.status==="idle",beforeConfirm);
        assert.equal((await counts()).appointments,1);
        const reference=receipt.messages.findLast(m=>m.role==="assistant").content.match(/appointment_[\w-]+/)[0];
        const secondCall=events.length;
        send({type:"start_call"});
        await until("second call listening",e=>e.type==="status"&&e.status==="listening",secondCall);
        const repeatStart=events.length;
        fixture("start");fixture("final","Yes, book it.");
        await until("voice repeat reads existing appointment",e=>e.type==="history"&&e.messages.at(-1)?.source==="voice"&&e.messages.at(-1)?.content.includes(reference)&&e.messages.filter(m=>m.source==="voice"&&m.role==="user"&&m.content==="Yes, book it.").length===2,repeatStart);
        assert.equal((await counts()).appointments,1);
        assert.equal((await planner()).calls,baseline.calls);
        send({type:"end_call"});
        const cursor=events.length;
        send({type:"history_request"});
        await until("persisted booking reference",e=>e.type==="history"&&e.messages.some(m=>m.role==="assistant"&&m.content.includes(reference)),cursor);
        assert.equal((await counts()).appointments,1);
        console.log("PASS: stale and ambiguous assent kept the revised offer unbooked. Planner offline, zero intent calls, and a new voice confirmation event and restored history returned the same reference with one booking.");
        console.log("PASS: interim and interrupted assent made zero bookings; only Thursday was booked, and a simulated speech disconnect preserved its saved receipt.");
    } finally { socket.close(); }
}
