import assert from "node:assert/strict";
import test from "node:test";
import { authenticatedSession, sessionPayload, signature } from "../src/auth.ts";
import { supportBasePath, supportCookieName, supportRoute } from "../src/support-base.ts";

test("embed paths accept literal local namespaces and reject URL syntax", () => {
    assert.equal(supportBasePath(null), "");
    assert.equal(supportBasePath("/help/chat"), "/help/chat");
    for (const input of ["//example.invalid", "https://example.invalid", "/a/../b",
        "/a/%2e%2e", "/a\\b", "/a?x", "/a#", "/help/", "/api/shadow", "/agents"]) {
        assert.throws(() => supportBasePath(input), Error);
    }
});

test("embed routing preserves the original origin, body and upgrade headers", async () => {
    const url = "https://example.invalid/help/api/login?test=1";
    const incoming = new Request(url, { method: "POST", headers: { Origin: "https://example.invalid" }, body: "fixture" });
    const routed = supportRoute(incoming, "/help");
    assert.equal(routed.url, "https://example.invalid/api/login?test=1");
    assert.equal(routed.headers.get("Origin"), "https://example.invalid");
    assert.equal(await routed.text(), "fixture");
    const socket = new Request("https://example.invalid/help/agents/my-voice-agent/example", {
        headers: { Upgrade: "websocket", Cookie: "fixture=value" }
    });
    assert.equal(supportRoute(socket, "/help").headers.get("Upgrade"), "websocket");
    assert.equal(supportRoute(socket, "/help").headers.get("Cookie"), "fixture=value");
    for (const path of ["/api/login", "/helpful/api/login", "/help/widget.js", "/help/api-fake"]) {
        assert.equal(supportRoute(new Request("https://example.invalid" + path), "/help"), null);
    }
});

test("a scoped session cookie cannot be renamed and replayed against another install", async () => {
    const id = crypto.randomUUID(), expires = String(Date.now() + 60_000);
    const secret = crypto.randomUUID();
    const first = supportCookieName("/first"), second = supportCookieName("/second");
    const mac = await signature(sessionPayload(id, expires, first), secret);
    const token = id + "." + expires + "." + mac;
    const request = name => new Request("https://example.invalid", { headers: { Cookie: name + "=" + token } });
    assert.equal((await authenticatedSession(request(first), secret, first)).id, id);
    assert.equal(await authenticatedSession(request(second), secret, second), null);
    assert.equal(await authenticatedSession(request("loopp"), secret), null);
    assert.notEqual(supportCookieName("/help-chat"), supportCookieName("/help/chat"));
});
