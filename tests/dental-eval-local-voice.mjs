import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";

export async function checkLocalVoiceBooking(origin, code, files, weekdayCheck = false) {
    assert.equal(new URL(origin).hostname,"127.0.0.1");
    const login = await fetch(origin + "/api/login",{method:"POST",headers:{Origin:origin},body:code});
    assert.equal(login.status,200);
    const {id} = await login.json();
    const socket = new WebSocket(origin.replace("http:","ws:")+"/agents/my-voice-agent/"+id,{
        headers:{Origin:origin,Cookie:login.headers.get("Set-Cookie").split(";")[0]}
    });
    const events = [];
    socket.on("close", code => events.push({type:"closed",code}));
    socket.on("message",(data,binary)=>{
        if (binary) {
            events.push({type:"local_wav",valid:data.toString("ascii",0,4)==="RIFF" && data.length>1000 &&
                data.subarray(44).some(value=>value!==0)});
        } else {
            try { events.push(JSON.parse(data.toString())); } catch {}
        }
    });
    socket.on("error",()=>{});
    const send = message => socket.send(JSON.stringify(message));
    async function event(description, match, from=0) {
        const deadline = Date.now()+45000;
        do {
            const found = events.slice(from).find(match);
            if (found) return found;
            if (socket.readyState===WebSocket.CLOSED) break;
            await wait(40);
        } while (Date.now()<deadline);
        const relevant = events.slice(from).filter(e=>["history","voice_admission_rejected","turn_rejected","error","status","closed","voice_call_timeout"].includes(e.type));
        const lastHistory = relevant.findLast(e=>e.type==="history");
        throw Error(description + " failed. " + JSON.stringify({
            events:relevant.map(e=>[e.type,e.code??e.status??e.message]).slice(-12),
            lastMessages:lastHistory?.messages?.slice(-2)
        }));
    }
    async function speak(file, expected) {
        // Fixtures are canonical PCM WAV files produced for this test.
        const audio=await readFile(join(files,file));
        assert.equal(audio.toString("ascii",0,4),"RIFF");
        assert.equal(audio.toString("ascii",12,16),"fmt ");
        assert.equal(audio.readUInt16LE(20),1);
        assert.equal(audio.readUInt16LE(22),1);
        assert.equal(audio.readUInt32LE(24),16000);
        assert.equal(audio.readUInt16LE(34),16);
        let offset=12;
        while(offset+8<=audio.length && audio.toString("ascii",offset,offset+4)!=="data") {
            const length=audio.readUInt32LE(offset+4);
            offset+=8+length+(length%2);
        }
        assert.equal(audio.toString("ascii",offset,offset+4),"data");
        const pcm=Buffer.concat([audio.subarray(offset+8,offset+8+audio.readUInt32LE(offset+4)),Buffer.alloc(41600)]);
        const from=events.length;
        for(let i=0;i<pcm.length;i+=1280) {
            socket.send(pcm.subarray(i,i+1280));
            await wait(8);
        }
        const history = await event(file+" reply",e=>e.type==="history" &&
            e.messages.at(-1)?.role==="assistant" && expected.test(e.messages.at(-1).content),from);
        assert.equal(history.messages.at(-2)?.source,"voice");
        await event(file+" synthesized speech",e=>e.type==="local_wav"&&e.valid,from);
        await event(file+" listening again",e=>e.type==="status"&&e.status==="listening",from);
        return history.messages.at(-1).content;
    }
    try {
        await event("authenticated history",e=>e.type==="history");
        send({type:"start_call"});
        const window = await event("local call window", e=>e.type==="voice_call_window");
        assert.equal(window.durationMs, 300000);
        const callStart = Date.now();
        await event("spoken greeting",e=>e.type==="local_wav"&&e.valid);
        await event("greeting completed",e=>e.type==="status"&&e.status==="listening");
        if (weekdayCheck) {
            const expected = /Do you mean Monday, [A-Za-z]+ \d+\?.*What time or time range/is;
            const tentative = await speak("monday.wav",expected);
            const corrected = await speak("correction.wav",expected);
            assert.equal(tentative, corrected);
            const date = corrected.match(/Do you mean (Monday, [A-Za-z]+ \d+)\?/)[1];
            const openings = await speak("any-time.wav", /Available cleanings.*Which option/is);
            assert.ok(openings.includes(date));
            assert.doesNotMatch(openings, /\b(?:Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), [A-Za-z]+ \d+\b/i);
            assert.ok(events.some(e=>e.type==="tool_event"&&e.name==="retrieve_policy"));
            if (process.argv.includes("--verify-long-voice")) {
                while (Date.now() - callStart < 62000) {
                    assert.equal(socket.readyState, WebSocket.OPEN, "voice connection closed before 62 seconds");
                    socket.send(Buffer.alloc(1280));
                    await wait(250);
                }
                const wednesday = await speak("week-after-next.wav", /time or time range works for you on Wednesday, [A-Za-z]+ \d+/i);
                assert.ok(!events.some(e=>e.type==="voice_call_timeout"));
                console.log("PASS: audio was accepted after 62 seconds of the same call. " + wednesday);
                const week = await speak("week-only.wav", /Which day works for you in the week of Monday/i);
                const day = await speak("wednesday-only.wav", /time or time range works for you on Wednesday, [A-Za-z]+ \d+/i);
                console.log("PASS: two separate WAV turns kept the requested week. " + week + " " + day);
            }
            assert.ok(!events.some(e=>e.type==="tool_event"&&e.name==="confirm_booking"));
            send({type:"end_call"});
            console.log("PASS: both spoken weekday requests chose " + date + ". The follow-up returned only that day's openings and saved no booking.");
            return;
        }
        await speak("booking.wav",/offer.*December 1.*2:00 PM.*Would you like me to book/is);
        assert.ok(!events.some(e=>e.type==="tool_event"&&e.name==="confirm_booking"));
        const confirmation=await speak("confirm.wav",/is booked.*December 1.*2:00 PM.*appointment_/is);
        const reference=confirmation.match(/appointment_[\w-]+/)?.[0];
        assert.ok(reference);
        const saved=await speak("readback.wav",/saved|booked/i);
        assert.ok(saved.includes(reference) && saved.includes("2:00 PM"));
        assert.equal(events.filter(e=>e.type==="tool_event"&&e.name==="confirm_booking"&&e.phase==="start").length,1);
        send({type:"end_call"});
        console.log("PASS: real Parakeet recognized three WAV turns; Qwen and local BGE produced the offer and confirmed booking; Kokoro returned audible WAV data and readback matched.");
    } finally { socket.close(); }
}
