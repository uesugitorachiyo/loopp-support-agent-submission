import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import corpus from "../src/policy/corpus.json" with { type: "json" };
import { buildCorpus, chunkDocument, isEffective, namespaceFor, normalizeSource, renderSelection, ABSTAIN } from "../src/policy/chunks.ts";
import { ingestPolicies, searchPolicies, newMeter } from "../src/policy/store.ts";

function sqliteBinding() {
  const db = new DatabaseSync(":memory:");
  const binding = {
    prepare(sql) {
      let params = [];
      return {
        bind(...values) { params = values; return this; },
        async all() { return { results: db.prepare(sql).all(...params), meta: {} }; },
        async run() { db.prepare(sql).run(...params); return { results: [], meta: {} }; }
      };
    },
    async batch(statements) { return Promise.all(statements.map(statement => statement.run())); }
  };
  return { binding, close: () => db.close() };
}

test("corpus matches the reviewed Markdown sources and IDs/spans repeat exactly", async () => {
  const first = await buildCorpus(corpus);
  assert.deepEqual(await buildCorpus(corpus), first);
  assert.equal(first.length, 30);
  assert.equal(first.filter(chunk => isEffective(chunk, "2026-11-24")).length, 13);
  for (const document of corpus) {
    assert.equal(normalizeSource(await readFile(new URL(`../fixtures/policies/${document.id}-v${document.version}.md`, import.meta.url), "utf8")), document.body);
    for (const chunk of first.filter(chunk => chunk.documentId === document.id && chunk.version === document.version)) {
      assert.equal(normalizeSource(document.body).slice(chunk.start, chunk.end), chunk.text);
      assert.equal(document.body.split("\n").slice(chunk.lineStart - 1, chunk.lineEnd).join("\n"), chunk.text);
      assert.ok(chunk.id.length <= 64);
      assert.ok(chunk.text.length <= 900);
      assert.notEqual(chunk.heading, "Reserved section");
    }
  }
});

test("effective intervals use an exclusive end, reject overlaps and preserve normalized Unicode spans", async () => {
  assert.equal(isEffective(corpus[0], "2026-10-31"), true);
  assert.equal(isEffective(corpus[0], "2026-11-01"), false);
  await assert.rejects(buildCorpus([corpus[0], { ...corpus[1], effectiveFrom: "2026-10-31" }]), /Overlapping/);
  await assert.rejects(buildCorpus([{ ...corpus[0], effectiveFrom: "2026-02-31" }]), /Invalid effective/);
  const document = { ...corpus[0], body: "\uFEFF# Test\r\n\r\n## 対象 🧪\r\n\r\n" + "é語 🧪 ".repeat(700) + "\r\n\r\n## Empty\r\n" };
  for (const chunk of await chunkDocument(document)) {
    assert.equal(normalizeSource(document.body).slice(chunk.start, chunk.end), chunk.text);
    assert.equal(/\p{Surrogate}/u.test(chunk.text), false);
  }
});

test("idempotent ingestion, immutable versions and FTS5 use the same SQL locally", async () => {
  const { binding, close } = sqliteBinding();
  try {
    const env = { POLICY_DB: binding };
    const one = await ingestPolicies(env, corpus, "2026-11-24", newMeter());
    const two = await ingestPolicies(env, corpus, "2026-11-24", newMeter());
    assert.deepEqual(one.ids, two.ids);
    assert.equal(one.namespace, two.namespace);
    assert.equal((await binding.prepare("SELECT count(*) AS n FROM loopp_policy_fts").all()).results[0].n, 30);
    const matches = await searchPolicies(env, "duplicate charge deadline", "keyword", "2026-11-24", newMeter());
    assert.ok(matches.some(chunk => chunk.heading === "Duplicate charges"));
    assert.ok(matches.every(chunk => chunk.version === "2.0"));
    await assert.rejects(ingestPolicies(env, [{ ...corpus[0], body: corpus[0].body + "changed" }], "2026-11-24", newMeter()), /immutable/);
  } finally { close(); }
});

test("citation output copies authoritative spans; malformed and injected model output fail closed", async () => {
  const chunks = (await buildCorpus(corpus)).filter(chunk => isEffective(chunk, "2026-11-24"));
  const selected = renderSelection('{"sources":[0]}', chunks);
  assert.ok(selected.answer.includes(chunks[0].text));
  assert.ok(selected.answer.includes(`/api/policy-sources/${chunks[0].documentId}/2.0#L`));
  for (const raw of ['not JSON', '{"sources":[99]}', '{"sources":[-1]}', '{"sources":["0"]}', '{"sources":[]}', '{"answer":"Refunds last forever"}']) assert.equal(renderSelection(raw, chunks).answer, ABSTAIN);
  assert.notEqual(await namespaceFor(chunks), await namespaceFor(chunks.slice(1)));
});

test("Vectorize results are joined to current D1 sources; retired and dangling IDs are discarded", async () => {
  const { binding, close } = sqliteBinding();
  try {
    await ingestPolicies({ POLICY_DB: binding }, corpus, "2026-11-24", newMeter());
    const chunks = await buildCorpus(corpus);
    const current = chunks.find(chunk => chunk.version === "2.0");
    const retired = chunks.find(chunk => chunk.version === "1.0");
    const env = { POLICY_DB: binding, AI: { async run() { return { data: [Array(384).fill(0.1)] }; } },
      POLICY_INDEX: {
        async getByIds(ids) { const active = chunks.filter(chunk => isEffective(chunk, "2026-11-24")); const namespace = await namespaceFor(active); return ids.map(id => ({ id, namespace })); },
        async query() { return { matches: [{ id: retired.id }, { id: "missing" }, { id: current.id }] }; }
      } };
    const matches = await searchPolicies(env, "fixture stale vectors", "vector", "2026-11-24", newMeter());
    assert.deepEqual(matches.map(chunk => chunk.id), [current.id]);
  } finally { close(); }
});

test("an unprocessed index snapshot is unavailable rather than a false no-evidence answer", async () => {
  const { binding, close } = sqliteBinding();
  try {
    const next = corpus.map(document => ({ ...document, version: document.version + ".1" }));
    await ingestPolicies({ POLICY_DB: binding }, next, "2026-11-24", newMeter());
    await assert.rejects(searchPolicies({ POLICY_DB: binding, POLICY_INDEX: { async getByIds() { return []; } } }, "pending snapshot", "vector", "2026-11-24", newMeter()), /not ready/);
  } finally { close(); }
});

test("publishing a future successor closes one interval without changing source bytes or present-day results", async () => {
  const { binding, close } = sqliteBinding();
  try {
    const initial = corpus.filter(document => !(document.id === "billing" && document.version === "3.0")).map(document => document.id === "billing" && document.version === "2.0" ? { ...document, effectiveTo: null } : document);
    const first = await ingestPolicies({ POLICY_DB: binding }, initial, "2026-11-24", newMeter());
    const published = await ingestPolicies({ POLICY_DB: binding }, corpus, "2026-11-24", newMeter());
    assert.deepEqual(first.active.map(chunk=>chunk.id), published.active.map(chunk=>chunk.id));
    assert.equal(first.namespace, published.namespace);
    const future = await searchPolicies({ POLICY_DB: binding }, "duplicate charge deadline", "keyword", "2027-01-01", newMeter());
    assert.ok(future.some(chunk=>chunk.documentId === "billing" && chunk.version === "3.0" && chunk.text.includes("45 calendar days")));
    assert.ok(future.every(chunk=>chunk.documentId !== "billing" || chunk.version === "3.0"));
    assert.equal((await binding.prepare("SELECT count(*) AS n FROM loopp_policy_supersessions").all()).results[0].n, 1);
    await assert.rejects(ingestPolicies({ POLICY_DB: binding }, initial, "2026-11-24", newMeter()), /only close once/);
  } finally { close(); }
});
