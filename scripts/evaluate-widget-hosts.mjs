import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import WebSocket from "ws";

// Offline only. Each process has its own fixture assets, D1 and Durable Objects.
const root = fileURLToPath(new URL("../", import.meta.url));
const client = join(root, "dist", "client");
const builds = await readFile(join(client, "widget.js"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const privateRoot = join(root, "private");
await mkdir(privateRoot, { recursive: true });
const run = await mkdtemp(join(privateRoot, "widget-hosts-"));
const workers = [];
const fixtureCode = "fixture";
const corpus = await readFile(join(root, "src", "policy", "corpus.json"), "utf8");
const documents = JSON.parse(corpus);
const stop = new Promise(done => {
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
});

async function prepare(name, port, base, product) {
    const directory = join(run, name);
    const assets = join(directory, "assets");
    await mkdir(assets, { recursive: true });
    if (base) {
        await cp(join(root, "tests", "widget-hosts"), assets, { recursive: true, filter: file => !file.endsWith(".md") });
        await mkdir(join(assets, "embedded"), { recursive: true });
        await cp(join(client, "assets"), join(assets, "embedded", "assets"), { recursive: true });
        await cp(join(client, "licenses"), join(assets, "embedded", "licenses"), { recursive: true });
        await cp(join(client, "widget.js"), join(assets, "embedded", "widget.js"));
    } else {
        await cp(client, assets, { recursive: true });
    }
    const entry = join(root, "tests", "recovery-worker.ts");
    const d1Id = randomUUID();
    const config = {
        name: "offline-widget-" + name,
        main: entry,
        compatibility_date: "2026-11-24",
        compatibility_flags: ["nodejs_compat"],
        workers_dev: false,
        preview_urls: false,
        assets: { directory: assets, run_worker_first: [base + "/api/*", base + "/agents/*"] },
        d1_databases: [{ binding: "POLICY_DB", database_name: "offline-fixture", database_id: d1Id, remote: false }],
        durable_objects: { bindings: [{ name: "MyVoiceAgent", class_name: "MyVoiceAgent" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["MyVoiceAgent"] }],
        vars: {
            SUPPORT_BASE_PATH: base,
            SUPPORT_CONFIG: JSON.stringify({ brand: "Loopp", product, language: "en" }),
            POLICY_ADMIN_ENABLED: "local-only",
            AI_BUDGET_ENFORCEMENT: "on",
            TEST_ACCESS_KEY: fixtureCode,
            SESSION_SIGNING_KEY: randomUUID() + randomUUID(),
            SESSION_KEY_ID: "offline-fixture"
        }
    };
    const configPath = join(directory, "wrangler.json");
    await writeFile(configPath, JSON.stringify(config));
    const wrangler = resolve(root, "node_modules", "wrangler", "bin", "wrangler.js");
    const worker = spawn(process.execPath, [wrangler, "dev", "--local", "--ip", "127.0.0.1",
        "--port", String(port), "--inspector-port", String(port + 10), "--config", configPath,
        "--persist-to", join(directory, "state")], {
        cwd: dirname(configPath), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" }
    });
    const log = createWriteStream(join(directory, "wrangler.log"));
    worker.stdout.pipe(log, { end: false });
    worker.stderr.pipe(log, { end: false });
    worker.once("close", () => log.end());
    workers.push(worker);
    const origin = "http://127.0.0.1:" + port;
    const assetPath = base ? "/embedded/widget.js" : "/widget.js";
    const stopAt = Date.now() + 30_000;
    while (Date.now() < stopAt && worker.exitCode === null) {
        const response = await fetch(origin + assetPath).catch(() => null);
        if (response?.ok) {
            assert.equal(digest(Buffer.from(await response.arrayBuffer())), digest(builds));
            return { origin, base, product, name };
        }
        await response?.body?.cancel();
        await wait(250);
    }
    throw new Error("The loopback worker for " + name + " did not start. See its ignored local log.");
}

async function verify({ origin, base, product }) {
    const url = path => origin + base + path;
    const post = (body, headers = {}) => ({ method: "POST", body, headers: { Origin: origin, ...headers } });
    assert.equal((await fetch(url("/api/session"))).status, 401);
    assert.equal((await fetch(url("/api/login"), post(fixtureCode, { Origin: "https://unrelated.example.invalid" }))).status, 403);
    const login = await fetch(url("/api/login"), post(fixtureCode));
    assert.equal(login.status, 200);
    const { id } = await login.json();
    const setCookie = login.headers.get("Set-Cookie");
    assert.ok(setCookie.includes("; HttpOnly; SameSite=Strict; Path=" + (base || "") + "/;"));
    const cookie = setCookie.split(";")[0];
    const headers = { Cookie: cookie };
    assert.equal((await (await fetch(url("/api/session"), { headers })).json()).id, id);
    if (base) assert.equal((await fetch(origin + "/api/session", { headers })).status, 404);
    const ingested = await fetch(url("/api/policies/ingest"), post(JSON.stringify({ documents }), {
        ...headers, "X-Loopp-Test-Key": fixtureCode
    }));
    assert.equal(ingested.status, 200);
    const document = documents.find(item => item.id === "subscription");
    const source = await fetch(url("/api/policy-sources/" + document.id + "/" + document.version), { headers });
    assert.equal(source.status, 200);
    assert.equal((await source.json()).version, document.version);
    const wsURL = url("/agents/my-voice-agent/" + id).replace(/^http:/, "ws:");
    await new Promise((done, reject) => {
        const socket = new WebSocket(wsURL, { headers: { Origin: origin, Cookie: cookie } });
        let greetingCount = 0, audioFrames = 0, startedCall = false, stopping = false, stage = "greeting";
        let fragments = 0, pending, modelCalls, callWindowAt, questions = 0;
        const testCallDeadline = !base && process.argv.includes("--voice-window");
        const testVoiceRate = !base && process.argv.includes("--voice-rate");
        const testVoiceControls = !base && process.argv.includes("--voice-controls");
        const ownerSequence = ["What can I do?", "Can you repeat?", "Tell me the deadline.", "What was... what what would happen if I cancel?"];
        const send = (type, extra = {}) => socket.send(JSON.stringify({ type, ...extra }));
        const speak = text => send("test_recovery_speech", { text });
        const timer = setTimeout(() => { socket.terminate(); reject(new Error("Timed out waiting for the configured voice lifecycle")); }, testCallDeadline ? 32_000 : 5_000);
        socket.once("error", error => { clearTimeout(timer); reject(error); });
        socket.on("message", (bytes, binary) => {
            try {
                if (binary) {
                    assert.ok(bytes.length > 0);
                    audioFrames++;
                    if (stage === "greeting") {
                        assert.equal(greetingCount, 1);
                        send("history_request");
                    }
                    return;
                }
                const message = JSON.parse(bytes.toString());
                if (message.type === "support_config") {
                    assert.equal(message.config.product, product);
                    if (!startedCall) {
                        startedCall = true;
                        send("start_call");
                    }
                } else if (message.type === "voice_call_window") {
                    assert.equal(message.durationMs, 25_000);
                    callWindowAt = Date.now();
                } else if (message.type === "voice_greeting") greetingCount++;
                else if (message.type === "history" && audioFrames === 1 && stage === "greeting") {
                    assert.equal(message.messages.length, 0);
                    assert.equal(message.turns.length, 0);
                    if (base) {
                        stage = "pending";
                        speak("Does the policy insure lunar radiation damage?");
                    } else if (testVoiceControls) {
                        stage = "voice-question-sequence";
                        speak(ownerSequence[0]);
                    } else if (testVoiceRate) {
                        stage = "rate-questions";
                        speak("What can you do with this?");
                    } else if (testCallDeadline) {
                        stage = "await-deadline";
                    } else {
                        stage = "done";
                        stopping = true;
                        send("end_call");
                    }
                } else if (message.type === "history" && stage === "pending" && message.turns.at(-1)?.evidence?.kind === "clarification") {
                    pending = message.turns.at(-1).evidence.nextContext;
                    stage = "before-fragments";
                    send("test_recovery_stats");
                } else if (message.type === "test_recovery_stats" && stage === "before-fragments") {
                    modelCalls = message.model;
                    stage = "fragments";
                    speak("What?");
                } else if (message.type === "voice_input_incomplete" && stage === "fragments") {
                    fragments++;
                    if (fragments === 1) speak("So my question");
                    else if (fragments === 2) speak("happening.");
                    else {
                        stage = "check-fragments";
                        send("history_request");
                    }
                } else if (message.type === "history" && stage === "check-fragments") {
                    assert.equal(message.turns.length, 1);
                    assert.equal(message.knowledgeReviews.length, 0);
                    assert.deepEqual(message.turns[0].evidence.nextContext, pending);
                    stage = "help";
                    speak("What what can you do with this?");
                } else if (message.type === "history" && stage === "help" && message.turns.at(-1)?.evidence?.kind === "service_help") {
                    assert.equal(message.turns.length, 2);
                    assert.equal(message.turns.at(-1).source, "voice");
                    assert.match(message.messages.at(-1).content, /I can answer questions about support policies/);
                    assert.deepEqual(message.turns.at(-1).evidence.nextContext, pending);
                    assert.equal(message.knowledgeReviews.length, 0);
                    stage = "after-help";
                    send("test_recovery_stats");
                } else if (message.type === "test_recovery_stats" && stage === "after-help") {
                    assert.equal(message.model, modelCalls);
                    stage = "followup";
                    speak("I mean exporting my account data.");
                } else if (message.type === "history" && stage === "followup" && message.knowledgeReviews.length === 1) {
                    assert.equal(message.knowledgeReviews[0].question, pending.policyReview.question);
                    assert.equal(message.knowledgeReviews[0].status, "pending");
                    stage = "review-still-optional";
                    speak("What can I do?");
                } else if (message.type === "history" && stage === "review-still-optional" && message.turns.length === 4 &&
                    message.turns.at(-1)?.status === "completed") {
                    assert.equal(message.knowledgeReviews.length, 1);
                    assert.equal(message.knowledgeReviews[0].status, "pending");
                    assert.equal(message.turns.at(-1).evidence.helpKind, "capabilities");
                    stage = "done";
                    stopping = true;
                    send("end_call");
                } else if (message.type === "history" && stage === "voice-question-sequence" &&
                    message.turns.length === questions + 1 && message.turns.at(-1)?.status === "completed") {
                    assert.equal(message.knowledgeReviews.length, 0);
                    const evidence = message.turns.at(-1).evidence;
                    if (questions === 3) {
                        assert.equal(evidence.kind, "answer");
                        assert.match(message.messages.at(-1).content, /Cancellation stops the next renewal/);
                        stage = "done";
                        stopping = true;
                        send("end_call");
                    } else {
                        assert.equal(evidence.helpKind, questions === 0 ? "capabilities" : "repeat_guidance");
                        speak(ownerSequence[++questions]);
                    }
                } else if (message.type === "history" && stage === "rate-questions" &&
                    message.turns.length === questions + 1 && message.turns.at(-1)?.status === "completed") {
                    assert.equal(message.turns.at(-1).evidence.kind, "service_help");
                    questions++;
                    if (questions === 4) stage = "rate-reject";
                    speak("What can you do with this?");
                } else if (message.type === "turn_rejected" && stage === "rate-reject") {
                    assert.equal(message.code, "rate_limited");
                    assert.equal(message.source, "voice");
                    assert.ok(message.retryAfterMs > 0 && message.retryAfterMs <= 60_000);
                    stage = "rate-listening";
                } else if (message.type === "status" && message.status === "listening" && stage === "rate-listening") {
                    stage = "rate-stats";
                    send("test_recovery_stats");
                } else if (message.type === "test_recovery_stats" && stage === "rate-stats") {
                    assert.equal(message.liveSessions, 1);
                    assert.equal(message.model, 0);
                    stage = "rate-history";
                    send("history_request");
                } else if (message.type === "history" && stage === "rate-history") {
                    assert.equal(message.turns.length, 4);
                    assert.ok(message.turns.every(turn => turn.status === "completed"));
                    stage = testCallDeadline ? "await-deadline" : "done";
                    if (!testCallDeadline) {
                        stopping = true;
                        send("end_call");
                    }
                } else if (message.type === "voice_call_timeout" && stage === "await-deadline") {
                    assert.equal(message.durationMs, 25_000);
                    assert.ok(Date.now() - callWindowAt >= 24_500);
                    stopping = true;
                } else if (message.type === "status" && message.status === "idle" && stopping && testCallDeadline) {
                    stage = "deadline-cleanup";
                    stopping = false;
                    send("test_recovery_stats");
                } else if ((message.type === "status" && message.status === "idle" && stopping) ||
                    (message.type === "test_recovery_stats" && stage === "deadline-cleanup")) {
                    if (testCallDeadline) assert.equal(message.liveSessions, 0);
                    clearTimeout(timer);
                    socket.close();
                    done();
                }
            } catch (error) { clearTimeout(timer); socket.terminate(); reject(error); }
        });
    });
}

async function verifyBudget({ origin }) {
    const login = await fetch(origin + "/api/login", {
        method: "POST", headers: { Origin: origin }, body: fixtureCode
    });
    assert.equal(login.status, 200);
    const { id } = await login.json();
    const headers = { Origin: origin, Cookie: login.headers.get("set-cookie").split(";")[0] };
    const socket = new WebSocket(origin.replace(/^http:/, "ws:") + "/agents/my-voice-agent/" + id, { headers });
    const events = [];
    socket.on("message", (bytes, binary) => {
        events.push(binary ? { type: "audio" } : JSON.parse(bytes.toString()));
    });
    const send = (type, extras) => socket.send(JSON.stringify({ type, ...extras }));
    async function observed(type, from = 0, match = () => true) {
        const stopAt = Date.now() + 5000;
        while (Date.now() < stopAt) {
            const event = events.slice(from).find(item => item.type === type && match(item));
            if (event) return event;
            await wait(20);
        }
        throw new Error("Offline budget test did not see " + type + "; received " + events.slice(from).map(event => event.type).join(", "));
    }
    const command = (type, reply, details, match) => {
        const from = events.length;
        send(type, details);
        return observed(reply, from, match);
    };
    async function availability(usedPercent, level, chat, voice) {
        const response = await fetch(origin + "/api/ai-budget", { headers });
        assert.equal(response.status, 200);
        const data = await response.json();
        const { publicOnly, day, resetAt, ...display } = data;
        assert.equal(publicOnly, true);
        assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
        assert.ok(Date.parse(resetAt) > Date.now());
        assert.deepEqual(display, { usedPercent, level, chat, voice });
        return display;
    }
    try {
        await observed("history");
        await availability(0, "available", true, true);
        await command("start_call", "audio");
        await command("test_recovery_budget_fill", "test_recovery_budget_filled", { target: 18999 });
        const beforeWarning = await availability(94, "available", true, false);
        await command("test_recovery_budget_fill", "test_recovery_budget_filled", { target: 19000 });
        const warning = await availability(95, "warning", true, false);
        await command("test_recovery_deplete_voice_reply", "test_recovery_deplete_voice_reply_ready");
        const from = events.length;
        const question = "What can you do with this?";
        send("test_recovery_speech", { text: question });
        const pause = await observed("voice_budget_pause", from);
        assert.equal(pause.answerAvailable, true);
        assert.equal(pause.questionSaved, true);
        const historyBeforePause = events.slice(from, events.indexOf(pause)).filter(item => item.type === "history").at(-1);
        assert.equal(historyBeforePause.turns.at(-1).status, "completed");
        assert.match(historyBeforePause.messages.at(-1).content, /I can answer questions about support policies/i);
        assert.ok(historyBeforePause.messages.some(message => message.content === question));
        await observed("status", from, event => event.status === "idle");
        const stats = await command("test_recovery_stats", "test_recovery_stats");
        assert.equal(stats.liveSessions, 0);
        assert.equal(stats.model, 0);
        assert.equal(events.slice(from).some(item => item.type === "audio"), false);
        const earlyStop = await availability(99, "blocked", false, false);
        const rejectedId = randomUUID();
        const rejected = await command("text_message", "turn_rejected", {
            requestId: rejectedId, text: "Preserve this draft"
        }, event => event.requestId === rejectedId);
        assert.equal(rejected.code, "budget_exhausted");
        const voiceRejected = await command("start_call", "voice_admission_rejected");
        assert.equal(voiceRejected.code, "budget_exhausted");
        const retained = await command("history_request", "history");
        assert.deepEqual(retained.messages, historyBeforePause.messages);
        assert.deepEqual(retained.turns, historyBeforePause.turns);
        await command("test_recovery_budget_fill", "test_recovery_budget_filled");
        const full = await availability(100, "blocked", false, false);
        return { beforeWarning, warning, earlyStop, full, retainedCompletedAnswer: true, activeTranscribersAfterStop: stats.liveSessions };
    } finally {
        socket.close();
    }
}

try {
    // Keep boot dependencies distinct. Both processes must settle before cleanup.
    const started = await Promise.allSettled([
        prepare("demo", 8831, "", "Fictional assessment support"),
        prepare("example", 8832, "/help", "Example Help Center support")
    ]);
    const hosts = started.map(result => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
    });
    const verified = await Promise.allSettled(hosts.map(verify));
    for (const result of verified) if (result.status === "rejected") throw result.reason;
    const dailyAllowance = process.argv.includes("--budget") ? await verifyBudget(hosts[0]) : undefined;
    console.log(JSON.stringify({
        sameWidgetSHA256: digest(builds),
        upstreamCalls: 0,
        verified: ["signed preview login", "same-origin check", "correct route and cookie scope",
            "versioned policy source", "real local SDK WebSocket and separate server profiles",
            "one SDK greeting with synthetic audio and no saved customer turn",
            "voice fragments leave the pending policy question unchanged and do not consume turns",
            "spoken capabilities bypass retrieval while an explicit follow-up still creates one review draft",
            "a pending review leaves the conversation and subsequent questions available"],
        dailyAllowance,
        callDeadline: process.argv.includes("--voice-window") ? { durationMs: 25_000, explicitEndNotice: true, activeTranscribersAfterStop: 0 } : undefined,
        voiceRate: process.argv.includes("--voice-rate") ? { completed: 4, rejected: 1, stillListening: true, modelCalls: 0 } : undefined,
        voiceControls: process.argv.includes("--voice-controls") ? { completedQuestions: 4, citedCancellationAnswer: true, unrelatedReviews: 0 } : undefined,
        pages: hosts.map(host => host.origin + "/"),
        browserFixtureCode: fixtureCode
    }, null, 2));
    if (process.argv.includes("--serve")) await stop;
} finally {
    for (const worker of workers) worker.kill();
}
