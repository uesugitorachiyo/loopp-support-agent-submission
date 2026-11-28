import { readFile } from "node:fs/promises";
import manifest from "../fixtures/dental/policy_manifest.json" with { type: "json" };

// Only the existing authenticated loopback administration route can publish.
const origin = new URL(process.argv[2] || "http://127.0.0.1:8797");
if (!["127.0.0.1", "localhost"].includes(origin.hostname) || origin.protocol !== "http:" ||
    origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash)
  throw Error("Use a loopback HTTP origin");
const key = process.env.TEST_ACCESS_KEY;
if (!key) throw Error("Supply the local preview access code through TEST_ACCESS_KEY");
const documents = await Promise.all(manifest.policies.map(async policy => {
  const body = (await readFile(new URL("../" + policy.source_path_from_repo_root, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
  return { id: policy.policy_id, title: /^# (.+)$/m.exec(body)?.[1], version: policy.version,
    effectiveFrom: policy.effective_from_local_date, effectiveTo: policy.effective_until_local_date_exclusive, body };
}));
const login = await fetch(new URL("/api/login", origin), { method: "POST", redirect:"error", headers: { Origin: origin.origin }, body: key });
if (!login.ok) throw Error("Preview login failed (" + login.status + ")");
const cookie = login.headers.getSetCookie()[0]?.split(";")[0];
if (!cookie) throw Error("Missing session cookie");
const response = await fetch(new URL("/api/policies/ingest", origin), { method: "POST", redirect:"error",
  headers: { Origin: origin.origin, Cookie: cookie, "X-Loopp-Test-Key": key, "Content-Type": "application/json" },
  body: JSON.stringify({ documents }) });
if (!response.ok) throw Error("Dental policy publication failed (" + response.status + ")");
const { documents: count, activeChunks, mutation } = await response.json();
console.log(`Verified D1 readback for ${count} documents and ${activeChunks} active chunks. ${mutation ? "Vector mutation submitted. Retrieval checks index readiness separately." : "Vector index unavailable."}`);
