import type { PolicyChunk } from "../policy/chunks.ts";
import { digest, normalizeSource } from "../policy/chunks.ts";
import { releaseFor } from "./policy.ts";
import { DentalError, requireDental as check, type Rules } from "./domain.ts";
import type { DentalDB } from "./store-schema.ts";

export type BookingEvidence = {
  evidence_id:string; effective_plan:string; rules_id:string; rules_version:string; usable_for_booking:boolean;
  sources?: PolicyChunk[];
};

// The vector adapter verifies the semantic content at retrieval. The authoritative booking
// transaction must still see the exact same immutable passages and a sole current release.
export async function currentEvidenceGuards(db:DentalDB,e:BookingEvidence,rules:Rules,day:string) {
  const release=releaseFor(rules);
  const plan=rules.plans[e.effective_plan as keyof Rules["plans"]];
  const required=[
    [plan?.policy_id,["Booking window and eligibility","Active membership and booking window"]],
    ["POL-BOOKING-001",["Duration, calendar and resources"]],
    ["POL-PRIVACY-001",["Concrete confirmation"]]
  ] as const;
  check(Array.isArray(e.sources) && e.sources.length===required.length,"POLICY_EVIDENCE_INSUFFICIENT");
  const guards:D1PreparedStatement[]=[];
  for (const [document,headings] of required) {
    const src=e.sources.find(c=>c.documentId===document && headings.some(h=>h===c.heading));
    check(src && src.text && src.text.startsWith("## "+src.heading+"\n"),"POLICY_EVIDENCE_INSUFFICIENT");
    const pin=release.documents[src.documentId];
    check(pin && pin.version===src.version && pin.sha256===src.sourceHash,"POLICY_VERSION_MISMATCH");
    const args=[src.documentId,src.version,src.sourceHash,src.id,src.text,src.heading,src.start,src.end,day,day,day,day];
    const select=`SELECT d.body FROM loopp_policy_documents d JOIN loopp_policy_chunks c ON d.document_id=c.document_id AND d.version=c.version
      WHERE d.document_id=? AND d.version=? AND d.source_hash=? AND c.id=? AND c.text=? AND c.heading=? AND c.start=? AND c.end=?
      AND d.effective_from<=? AND (d.effective_to IS NULL OR d.effective_to>?)
      AND (SELECT count(*) FROM loopp_policy_documents d2 WHERE d.document_id=d2.document_id AND d2.effective_from<=?
        AND (d2.effective_to IS NULL OR d2.effective_to>?))=1`;
    const doc=await db.prepare(select).bind(...args).first<{body:string}>().catch(()=>{throw new DentalError("POLICY_UNAVAILABLE");});
    check(doc && await digest(normalizeSource(doc.body))===pin.sha256 && doc.body.slice(src.start,src.end)===src.text,"POLICY_VERSION_MISMATCH");
    guards.push(db.prepare("INSERT INTO dental_policy_guard SELECT CASE WHEN EXISTS("+select+" AND d.body=?) THEN 1 ELSE 0 END").bind(...args,doc.body));
  }
  return guards;
}

