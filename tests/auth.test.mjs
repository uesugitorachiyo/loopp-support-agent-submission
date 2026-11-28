import test from "node:test";
import assert from "node:assert/strict";
import { signature, session } from "../src/auth.ts";

const secret = "synthetic-fixture-only";
const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
async function cookie(expires = String(Date.now() + 60000)) {
  const token = id + "." + expires;
  return "loopp=" + token + "." + await signature(token, secret);
}
test("valid signed session roundtrips", async () => {
  assert.equal(await session(new Request("https://example.invalid", { headers: { Cookie: await cookie() } }), secret), id);
});
test("missing, expired, tampered and wrong-secret sessions fail", async () => {
  for (const headers of [{}, { Cookie: await cookie("1") }, { Cookie: (await cookie()).replace(id, "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee") }]) {
    assert.equal(await session(new Request("https://example.invalid", { headers }), secret), null);
  }
  assert.equal(await session(new Request("https://example.invalid", { headers: { Cookie: await cookie() } }), "wrong"), null);
});

test("the preview login code cannot forge a server-signed room cookie", async () => {
  const prefix = id + "." + String(Date.now()+60000);
  const forged = "loopp=" + prefix + "." + await signature(prefix,"synthetic-preview-code");
  assert.equal(await session(new Request("https://example.invalid",{headers:{Cookie:forged}}),secret),null);
});
