import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { generateText } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { DailyAIBudget, budgetedAI, budgetAvailability, reservationFor, aiBudgetError, VOICE_START_HEADROOM } from "../src/ai-budget.ts";
import { failureCode, recoveryText } from "../src/observability.ts";

function database() {
  const sql = new DatabaseSync(":memory:");
  const binding = { prepare(query) {
    let values = [];
    return { bind(...args) { values = args; return this; },
      async run() { sql.prepare(query).run(...values); return { success: true }; },
      async first() { return sql.prepare(query).get(...values) ?? null; }
    };
  } };
  return { sql, binding, close: () => sql.close() };
}
const embedding = { text: ["synthetic"] };

test("temporary bypass records over-cap work, reenabling and expiry block without resetting history", async () => {
 const d=database();let now=Date.parse('2026-11-25T12:00:00Z');
 try {
  const normal=new DailyAIBudget(d.binding,{},()=>now);await normal.reserve(400000);
  const settings={AI_BUDGET_ENFORCEMENT:'off',AI_BUDGET_BYPASS_UNTIL:'2026-11-25T13:00:00Z'};
  const open=new DailyAIBudget(d.binding,settings,()=>now);await open.reserve(1000);
  const s=await open.snapshot();assert.equal(s.reservedNeurons,401000);assert.equal(s.enforcementEnabled,false);assert.equal(s.remainingReservationNeurons,0);
  await assert.rejects(()=>normal.reserve(1),e=>e.code==='exhausted');
  now=Date.parse(settings.AI_BUDGET_BYPASS_UNTIL);assert.equal((await open.snapshot()).enforcementEnabled,true);
  await assert.rejects(()=>open.reserve(1),e=>e.code==='exhausted');assert.equal((await normal.snapshot()).reservedNeurons,401000);
 }finally{d.close();}
});
test("bypass is trusted configuration only and never bypasses storage, input or model guards",async()=>{
 const d=database(),now=()=>Date.parse('2026-11-25T12:00:00Z');try{
  let calls=0;const provider={async run(){calls++;return {};}};
  for(const settings of [{AI_BUDGET_ENFORCEMENT:'false'},{AI_BUDGET_ENFORCEMENT:'off'},{AI_BUDGET_ENFORCEMENT:'off',AI_BUDGET_BYPASS_UNTIL:'invalid'},{AI_BUDGET_ENFORCEMENT:'off',AI_BUDGET_BYPASS_UNTIL:'2026-11-26T12:00:00Z'}])await assert.rejects(()=>budgetedAI(provider,d.binding,settings,{now}).run('@cf/baai/bge-small-en-v1.5',embedding));
  const settings={AI_BUDGET_ENFORCEMENT:'off',AI_BUDGET_BYPASS_UNTIL:'2026-11-25T13:00:00Z'};
  await assert.rejects(()=>budgetedAI(provider,undefined,settings,{now}).run('@cf/baai/bge-small-en-v1.5',embedding),e=>e.code==='unavailable');
  const client=budgetedAI(provider,d.binding,settings,{now});await assert.rejects(()=>client.run('unknown',{}));await assert.rejects(()=>client.run('@cf/qwen/qwen3.8-27b',{}));assert.equal(calls,0);
 }finally{d.close();}
});

test("default 400000 cap is durable across budget objects and admits exactly the remaining reservation", async () => {
  const d = database(); try {
    const first = new DailyAIBudget(d.binding);
    assert.equal((await first.snapshot()).limitNeurons, 400000);
    await first.reserve(399999); await new DailyAIBudget(d.binding).reserve(1);
    await assert.rejects(() => first.reserve(1), e => e.code === "exhausted");
    const snapshot = await new DailyAIBudget(d.binding).snapshot();
    assert.equal(snapshot.reservedNeurons, 400000); assert.equal(snapshot.remainingReservationNeurons, 0);
  } finally { d.close(); }
});

test("concurrent rooms share one conditional SQL counter; rejected work never reaches the binding", async () => {
  const d = database(); try {
    let dispatched = 0;
    const provider = { async run() { dispatched++; return { data: [[0]] }; } };
    const clients = Array.from({ length: 25 }, () => budgetedAI(provider, d.binding, { AI_DAILY_NEURON_LIMIT: "5" }));
    const results = await Promise.allSettled(clients.map(client => client.run("@cf/baai/bge-small-en-v1.5", embedding)));
    assert.equal(dispatched, 5); assert.equal(results.filter(x => x.status === "fulfilled").length, 5);
    assert.equal(results.filter(x => x.status === "rejected" && x.reason.code === "exhausted").length, 20);
    assert.equal((await new DailyAIBudget(d.binding).snapshot()).reservedNeurons, 5);
  } finally { d.close(); }
});

test("UTC rollover starts a new application day without erasing previous reservations", async () => {
  const d = database(); let now = Date.parse("2026-11-24T23:59:59Z"); try {
    const budget = new DailyAIBudget(d.binding, { AI_DAILY_NEURON_LIMIT: "2" }, () => now);
    await budget.reserve(2); await assert.rejects(() => budget.reserve(1));
    now += 2000; assert.equal((await budget.snapshot()).day, "2026-11-25"); await budget.reserve(2);
    assert.equal(d.sql.prepare("SELECT count(*) n FROM loopp_ai_daily_budget").get().n, 2);
    now -= 2000; await assert.rejects(() => budget.reserve(1));
  } finally { d.close(); }
});

test("trusted initial usage cannot be lowered and a day limit cannot be raised after admission", async () => {
  const d = database(), now = () => Date.parse("2026-11-24T12:00:00Z"); try {
    const config = { AI_DAILY_NEURON_LIMIT: "20000", AI_BUDGET_INITIAL_DAY: "2026-11-24", AI_BUDGET_INITIAL_NEURONS: "19999" };
    await new DailyAIBudget(d.binding, config, now).reserve(1);
    await assert.rejects(() => new DailyAIBudget(d.binding, { ...config, AI_BUDGET_INITIAL_NEURONS: "0" }, now).reserve(1));
    const s = await new DailyAIBudget(d.binding, {}, now).snapshot(); assert.equal(s.baselineNeurons, 19999); assert.equal(s.remainingReservationNeurons, 0);
    const otherDay = () => Date.parse("2026-11-25T12:00:00Z");
    await new DailyAIBudget(d.binding, { AI_DAILY_NEURON_LIMIT: "2" }, otherDay).reserve(2);
    await assert.rejects(() => new DailyAIBudget(d.binding, {}, otherDay).reserve(1));
  } finally { d.close(); }
});

test("failed provider work retains its reservation and wrapper composition does not charge twice", async () => {
  const d = database(); try {
    const upstream = Error("Synthetic provider failure"); let calls = 0;
    const wrapped = budgetedAI({ async run() { calls++; throw upstream; } }, d.binding, { AI_DAILY_NEURON_LIMIT: "1" });
    assert.equal(budgetedAI(wrapped, d.binding, {}), wrapped);
    await assert.rejects(() => wrapped.run("@cf/baai/bge-small-en-v1.5", embedding), e => e === upstream);
    await assert.rejects(() => wrapped.run("@cf/baai/bge-small-en-v1.5", embedding), e => e.code === "exhausted");
    assert.equal(calls, 1); assert.equal((await new DailyAIBudget(d.binding).snapshot()).reservedNeurons, 1);
  } finally { d.close(); }
});

test("unknown models, unbounded outputs, oversized inputs and invalid config fail before provider dispatch", async () => {
  const d = database(); try {
    let calls = 0; const provider = { async run() { calls++; } }, client = budgetedAI(provider, d.binding, {});
    for (const [model, input] of [
      ["unknown-model", {}], ["@cf/qwen/qwen3.8-27b", { messages: [] }],
      ["@cf/qwen/qwen3.8-27b", { max_tokens: 1025 }],
      ["@cf/qwen/qwen3.8-27b", { max_tokens: 1, max_completion_tokens: 2 }],
      ["@cf/baai/bge-small-en-v1.5", { text: ["x".repeat(66000)] }]
    ]) await assert.rejects(() => client.run(model, input));
    for (const value of ["400001", "NaN", "-1", "1.5"]) await assert.rejects(() => budgetedAI(provider, d.binding, { AI_DAILY_NEURON_LIMIT: value }).run("@cf/baai/bge-small-en-v1.5", embedding));
    assert.equal(calls, 0); assert.equal((await new DailyAIBudget(d.binding).snapshot()).reservedNeurons, 0);
    assert.equal((await new DailyAIBudget(d.binding, { AI_DAILY_NEURON_LIMIT: "" }).snapshot()).limitNeurons, 400000);
    assert.equal((await new DailyAIBudget(d.binding, { AI_DAILY_NEURON_LIMIT: "400000" }).snapshot()).limitNeurons, 400000);
  } finally { d.close(); }
});

test("missing or failed storage fails closed; already cancelled work does not consume a reservation", async () => {
  const d = database(); try {
    let calls = 0; const provider = { async run() { calls++; } };
    await assert.rejects(() => budgetedAI(provider, undefined, {}).run("@cf/baai/bge-small-en-v1.5", embedding), e => e.code === "unavailable");
    const broken = { prepare() { throw Error("Synthetic storage outage"); } };
    await assert.rejects(() => budgetedAI(provider, broken, {}).run("@cf/baai/bge-small-en-v1.5", embedding), e => e.code === "unavailable");
    const c = new AbortController(); c.abort();
    await assert.rejects(() => budgetedAI(provider, d.binding, {}).run("@cf/baai/bge-small-en-v1.5", embedding, { signal: c.signal }));
    assert.equal(calls, 0); assert.equal((await new DailyAIBudget(d.binding).snapshot()).reservedNeurons, 0);
  } finally { d.close(); }
});

test("TTS/embedding/LLM reservations are explicit and pinned; input and options are forwarded unchanged", async () => {
  const d = database(); try {
    assert.equal(reservationFor("@cf/deepgram/aura-1", { text: "a".repeat(1000) }), 1705);
    assert.equal(reservationFor("@cf/deepgram/aura-1", { text: "😀" }), 4);
    assert.equal(reservationFor("@cf/deepgram/flux", {}, { websocket: true }), 1000);
    assert.throws(() => reservationFor("@cf/deepgram/flux", {}));
    const input = { text: "A short fictional reply." }, options = { returnRawResponse: true }, response = new Response("fixture");
    const client = budgetedAI({ async run(model, got, opts) { assert.equal(got, input); assert.equal(opts, options); return response; } }, d.binding, {});
    assert.equal(await client.run("@cf/deepgram/aura-1", input, options), response);
    const model = createWorkersAI({ binding: budgetedAI({ async run(_model, body) { assert.equal(body.max_tokens, 1024); return { choices: [{ message: { role: "assistant", content: "fixture" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } }; } }, d.binding, {}) })("@cf/qwen/qwen3.8-27b");
    assert.equal((await generateText({ model, prompt: "Synthetic question", maxOutputTokens: 1024, maxRetries: 0 })).text, "fixture");
  } finally { d.close(); }
});

test("continuous STT reserves before connection and has a hard local socket deadline without refunds", async () => {
  const d = database(); try {
    let fired, delay, cleared = 0, closes = 0, closeListener;
    const socket = { close() { closes++; closeListener?.(); }, addEventListener(name, listener) { assert.equal(name, "close"); closeListener = listener; } };
    const response = { webSocket: socket }; let calls = 0;
    const client = budgetedAI({ async run() { calls++; return response; } }, d.binding, { AI_DAILY_NEURON_LIMIT: "1000" }, { timers: { set(fn, ms) { fired = fn; delay = ms; return 1; }, clear() { cleared++; } } });
    assert.equal(await client.run("@cf/deepgram/flux", {}, { websocket: true }), response); assert.equal(delay, 60000);
    fired(); assert.equal(closes, 1); assert.equal(cleared, 1);
    await assert.rejects(() => client.run("@cf/deepgram/flux", {}, { websocket: true }), e => e.code === "exhausted");
    assert.equal(calls, 1); assert.equal((await new DailyAIBudget(d.binding).snapshot()).reservedNeurons, 1000);
  } finally { d.close(); }
});

test("five-minute voice admission and the STT watchdog use the extended reservation", async () => {
  const d = database();
  try {
    const settings = { PREVIEW_CALL_SECONDS: "300" };
    const budget = new DailyAIBudget(d.binding, settings);
    const before = await budget.snapshot();
    assert.equal(budgetAvailability({ ...before, remainingReservationNeurons: VOICE_START_HEADROOM }, "300").voice, false);
    assert.equal(budgetAvailability({ ...before, remainingReservationNeurons: VOICE_START_HEADROOM + 4084 }, "300").voice, true);
    const socket = { close() {}, addEventListener() {} };
    const client = budgetedAI({ async run() {
      assert.equal((await budget.snapshot()).reservedNeurons, 5084);
      return { webSocket: socket };
    } }, d.binding, settings, { timers: { set(_close, ms) {
      assert.equal(ms, 305_000);
      return 1;
    }, clear() {} } });
    await client.run("@cf/deepgram/flux", {}, { websocket: true });
  } finally { d.close(); }
});

test("budget exhaustion remains distinguishable through SDK error wrapping", async () => {
  const d = database(); try {
    const model = createWorkersAI({ binding: budgetedAI({ async run() { throw Error("Must not dispatch"); } }, d.binding, { AI_DAILY_NEURON_LIMIT: "0" }) })("@cf/qwen/qwen3.8-27b");
    await assert.rejects(() => generateText({ model, prompt: "Synthetic", maxOutputTokens: 1024, maxRetries: 0 }), e => {
      assert.equal(aiBudgetError(e)?.code, "exhausted"); assert.equal(failureCode(e), "budget_exhausted"); assert.match(recoveryText(failureCode(e)), /No additional AI request/); return true;
    });
  } finally { d.close(); }
});
