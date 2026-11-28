import assert from "node:assert/strict";
import { test } from "node:test";
import { openGeminiLive } from "../src/gemini-live.ts";

test("relay waits for setup, streams PCM, returns a verified demo receipt and forwards interruption", async t => {
  class Socket extends EventTarget {
    readyState = WebSocket.OPEN;
    sent = [];
    accept() {}
    send(data) { this.sent.push(typeof data === "string" ? JSON.parse(data) : data); }
    close() { this.readyState = WebSocket.CLOSED; }
    message(data) { this.dispatchEvent(new MessageEvent("message", { data })); }
  }
  const client = new Socket(), browser = new Socket(), google = new Socket();
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.match(url, /^https:\/\/generativelanguage\.googleapis\.com\/ws\//);
    assert.equal(options.headers["x-goog-api-key"], "fixture-key");
    return { webSocket: google };
  });
  const savedPair = globalThis.WebSocketPair;
  const NativeResponse = globalThis.Response;
  globalThis.WebSocketPair = class { constructor() { return { 0: client, 1: browser }; } };
  globalThis.Response = class { constructor(_body, options) { Object.assign(this, options); } };
  t.after(() => { globalThis.WebSocketPair = savedPair; globalThis.Response = NativeResponse; });
  const request = new Request("http://127.0.0.1/api/gemini-live", { headers: { Upgrade: "websocket" } });
  const response = openGeminiLive(request, "fixture-key");
  t.after(() => browser.dispatchEvent(new Event("close")));
  assert.equal(response.status, 101);
  assert.equal(openGeminiLive(request, "fixture-key").status, 429);
  await new Promise(setImmediate);
  assert.equal(google.sent[0].setup.model, "models/gemini-3.8-live");
  browser.message(new Uint8Array([1, 2]).buffer);
  assert.equal(google.sent.length, 1);
  google.message(JSON.stringify({ setupComplete: {} }));
  assert.equal(browser.sent[0].type, "gemini_ready");
  browser.message(new Uint8Array([1, 2]).buffer);
  assert.deepEqual(google.sent[1].realtimeInput.audio, { mimeType: "audio/pcm;rate=16000", data: "AQI=" });

  const sendGoogle = value => google.message(JSON.stringify(value));
  const lookup = { id: "t1", name: "lookup_demo_case", args: { case_id: "LP-1042" } };
  sendGoogle({ toolCall: { functionCalls: [lookup] } });
  sendGoogle({ toolCall: { functionCalls: [lookup] } });
  assert.deepEqual(google.sent[2], google.sent[3]);
  assert.equal(google.sent[2].toolResponse.functionResponses[0].response.status, "awaiting review");
  assert.equal(browser.sent.filter(message => message.type === "gemini_tool").length, 1);
  sendGoogle({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AwQ=" } }] } } });
  assert.deepEqual(browser.sent.at(-1), new Uint8Array([3, 4]));
  sendGoogle({ serverContent: { interrupted: true }, usageMetadata: { promptTokenCount: 20 } });
  assert.equal(browser.sent.at(-2).type, "playback_interrupt");
  assert.equal(browser.sent.at(-1).usage.promptTokenCount, 20);
  browser.dispatchEvent(new Event("close"));
  assert.equal(google.readyState, WebSocket.CLOSED);
});
