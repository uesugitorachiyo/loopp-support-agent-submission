import config from "../../fixtures/dental/clinic_config.json" with { type: "json" };
import manifest from "../../fixtures/dental/policy_manifest.json" with { type: "json" };
import catalog from "../../fixtures/dental/policy_hashes.json" with { type: "json" };
import { digest, normalizeSource, type PolicyChunk, type PolicyDocument } from "../policy/chunks.ts";
import { newMeter, readCurrentSource, searchPolicies, type PolicyBindings } from "../policy/store.ts";

import { DentalError, type Rules } from "./domain.ts";
import { ensureSchema } from "./store-schema.ts";

type Plan = keyof typeof config.plans;
type Topic = "booking" | "plan" | "privacy" | "scope";
export const bookingWindowHeadings = ["Booking window and eligibility", "Active membership and booking window"];
const current = manifest.policies.filter(policy =>
  policy.status === "current" && policy.clinic_id === config.clinic.clinic_id &&
  policy.rules_id === config.rules_id && policy.rules_version === config.rules_version);
const approvedHashes = new Map(Object.entries(catalog));

// The default bundle is pinned to the handoff. An isolated deployment may
// install an independently reviewed release descriptor in its trusted D1 rules row.
type Release = { rules_id: string; rules_version: string; general_days: number; member_days: number;
  effective_from: string; documents: Record<string, {version: string; sha256: string}> };
export type PublishedRules = Rules & { policy_release?: Release };
const baseline: Release = {
  rules_id: config.rules_id, rules_version: config.rules_version,
  general_days: config.plans.general.horizon_local_calendar_days,
  member_days: config.plans.care_member.horizon_local_calendar_days,
  effective_from: current[0].effective_from_local_date,
  documents: Object.fromEntries(current.map(p => [p.policy_id, {version:p.version, sha256:approvedHashes.get(p.source_path_from_repo_root)!}]))
};
export function releaseFor(rules: PublishedRules) {
  const release = rules.policy_release ?? baseline;
  if (release.rules_id !== rules.rules_id || release.rules_version !== rules.rules_version ||
      release.general_days !== rules.plans.general.horizon_local_calendar_days ||
      release.member_days !== rules.plans.care_member.horizon_local_calendar_days ||
      rules.clinic.clinic_id !== config.clinic.clinic_id ||
      Object.keys(release.documents).length !== current.length ||
      current.some(p => !release.documents[p.policy_id]))
    throw new DentalError("POLICY_VERSION_MISMATCH");
  return release;
}
async function approvedSource(document: PolicyDocument, release: Release) {
  const policy = current.find(item => item.policy_id === document.id);
  const pin = release.documents[document.id];
  if (!policy || !pin || pin.version !== document.version || release.effective_from !== document.effectiveFrom)
    return false;
  const body = normalizeSource(document.body);
  const title = /^# (.+)$/m.exec(body)?.[1];
  const front = body.split("---\n")[1] ?? "";
  const fields = Object.fromEntries(front.split("\n").filter(line=>line.includes(": ")).map(line=>line.split(": ")));
  return document.title === title && fields.policy_id === policy.policy_id && fields.status === "current" &&
    fields.version === pin.version && fields.clinic_id === policy.clinic_id &&
    fields.rules_id === release.rules_id && fields.rules_version === release.rules_version &&
    fields.effective_from_local_date === release.effective_from && await digest(body) === pin.sha256;
}

export async function installedPolicyRules(db: D1Database): Promise<PublishedRules> {
  await ensureSchema(db);
  const row = await db.prepare("SELECT config FROM dental_rules WHERE clinic_id=?").bind(config.clinic.clinic_id).first<{config:string}>();
  if (!row) throw new DentalError("POLICY_VERSION_MISMATCH");
  return JSON.parse(row.config);
}

// Validate the complete current bundle and any prior versions it explicitly closes.
export async function validateDentalSnapshot(documents: PolicyDocument[], rules: PublishedRules = config) {
  const release = releaseFor(rules);
  const active = documents.filter(d => d.effectiveTo === null);
  const history = documents.filter(d => d.effectiveTo !== null);
  if (active.length !== current.length || new Set(active.map(doc => doc.id)).size !== current.length ||
      !(await Promise.all(active.map(doc => approvedSource(doc, release)))).every(Boolean) ||
      !(await Promise.all(history.map(async doc => doc.effectiveTo === release.effective_from && await approvedSource(doc, baseline)))).every(Boolean))
    throw new DentalError("POLICY_VERSION_MISMATCH");
}

export async function retrieveDentalPolicy(env: PolicyBindings, query: string, plan: Plan, day: string, topic: Topic = "booking", rules: PublishedRules = config, meter=newMeter()): Promise<PolicyChunk[]> {
  if (!Object.hasOwn(rules.plans, plan)) throw new DentalError("POLICY_EVIDENCE_INSUFFICIENT");
  const release = releaseFor(rules);
  const planId = rules.plans[plan].policy_id;
  const booking = "POL-BOOKING-001";
  const privacy = "POL-PRIVACY-001";
  const planPassage = {id:planId, headings:bookingWindowHeadings,
    hint:plan + " scheduling plan booking window eligibility membership calendar days"};
  const requirements: {id: string; headings?: string[]; hint: string}[] =
    topic === "scope" ? [{ id: "POL-SUPPORT-001", hint:"supported assistance staff review and limits" }] :
    topic === "privacy" ? [{ id: privacy, hint:"account scope privacy and final confirmation" }] :
    topic === "plan" ? [planPassage, {id:planId,
      headings:["Membership expiry and non-enrollment","Contract changes and uncertainty"],
      hint:"membership expiry contract changes uncertainty expired non-enrollment general plan"}] : [
      planPassage,
      { id: booking, headings: ["Duration, calendar and resources"], hint:"duration calendar and resources opening intervals cleaning hygienist chair availability" },
      { id: privacy, headings: ["Concrete confirmation"], hint:"concrete confirmation current booking proposal explicit final consent" }
    ];
  const rank = (question: string, verifyIndex: boolean) =>
    searchPolicies(env, question, "vector", day, meter, {topK:8, verifyIndex});
  const ranked = await rank(query, true);
  const selected: PolicyChunk[] = [];
  for (const requirement of requirements) {
    const applies = (chunk: PolicyChunk) => chunk.documentId === requirement.id &&
      (!requirement.headings || requirement.headings.includes(chunk.heading));
    // One focused semantic search can supply a missing required source. Only
    // actual vector hits are eligible, even when a mandatory section is known.
    const chunk = ranked.find(applies) ??
      (await rank(requirement.hint + ". " + query.slice(0,180), false)).find(applies);
    if (!chunk) throw new DentalError("POLICY_EVIDENCE_INSUFFICIENT");
    const source = await readCurrentSource(env.POLICY_DB, chunk.documentId, chunk.version, day);
    if (!source || !(await approvedSource(source, release)) || source.sourceHash !== chunk.sourceHash ||
        await digest(normalizeSource(source.body)) !== chunk.sourceHash ||
        !chunk.text.trim() || source.body.slice(chunk.start, chunk.end) !== chunk.text ||
        !chunk.text.startsWith("## " + chunk.heading + "\n"))
      throw new DentalError("POLICY_VERSION_MISMATCH");
    selected.push(chunk);
  }
  return selected;
}
