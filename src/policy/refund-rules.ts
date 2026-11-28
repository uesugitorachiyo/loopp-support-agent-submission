import { digest, normalizeSource, type PolicyDocument } from "./chunks.ts";
// A small, versioned policy format, not a prose parser or general rules engine.
// The structured block is part of the cited source and its SHA-256.
export interface RefundRule {
    schema: "support-refund/v1";
    ruleSet: string;
    reportWindowDays: number;
    eligibleTiers: string[];
    eligibleStatuses: string[];
    currencies: {
        code: string;
        minorUnit: number;
    }[];
}
export const REFUND_RULE_SCHEMA = "CREATE TABLE IF NOT EXISTS loopp_refund_rules (document_id TEXT NOT NULL, policy_version TEXT NOT NULL, rule_set TEXT NOT NULL, source_hash TEXT NOT NULL, rule_json TEXT NOT NULL, PRIMARY KEY(document_id,policy_version))";
const label = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
export function validateRefundRule(value: unknown): RefundRule {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw Error("Invalid structured refund rule");
    const r = value as RefundRule;
    if (Object.keys(r).sort().join(",") !== "currencies,eligibleStatuses,eligibleTiers,reportWindowDays,ruleSet,schema" || r.schema !== "support-refund/v1" || !label(r.ruleSet) || !Number.isInteger(r.reportWindowDays) || r.reportWindowDays < 0 || r.reportWindowDays > 3650)
        throw Error("Invalid structured refund rule");
    for (const items of [r.eligibleTiers, r.eligibleStatuses])
        if (!Array.isArray(items) || !items.length || items.length > 16 || items.some(item => !label(item)) || new Set(items).size !== items.length)
            throw Error("Invalid rule eligibility values");
    if (!Array.isArray(r.currencies) || !r.currencies.length || r.currencies.length > 16 || r.currencies.some(c => !c || Object.keys(c).sort().join(",") !== "code,minorUnit" || !/^[A-Z]{3}$/.test(c.code) || !Number.isInteger(c.minorUnit) || c.minorUnit < 0 || c.minorUnit > 4) || new Set(r.currencies.map(c => c.code)).size !== r.currencies.length)
        throw Error("Invalid rule currencies");
    return { schema: r.schema, ruleSet: r.ruleSet, reportWindowDays: r.reportWindowDays, eligibleTiers: [...r.eligibleTiers].sort(), eligibleStatuses: [...r.eligibleStatuses].sort(), currencies: r.currencies.map(c => ({ ...c })).sort((a, b) => a.code.localeCompare(b.code)) };
}
export function extractRefundRule(body: string): {
    rule: RefundRule;
    text: string;
    lineStart: number;
    lineEnd: number;
} | undefined {
    const fence = String.fromCharCode(96).repeat(3), normalized = normalizeSource(body);
    const blocks = [...normalized.matchAll(new RegExp("^" + fence + "support-refund\\n([\\s\\S]*?)^" + fence + "[ \\t]*$", "gm"))];
    if (!blocks.length) {
        if (normalized.includes(fence + "support-refund"))
            throw Error("Malformed structured refund rule");
        return;
    }
    if (blocks.length !== 1)
        throw Error("Ambiguous structured refund rule");
    const block = blocks[0], rule = validateRefundRule(JSON.parse(block[1]));
    const lineStart = normalized.slice(0, block.index).split("\n").length;
    return { rule, text: block[0], lineStart, lineEnd: lineStart + block[0].split("\n").length - 1 };
}
export function withRefundRule(document: PolicyDocument, rule: RefundRule): PolicyDocument {
    const fence = String.fromCharCode(96).repeat(3);
    if (extractRefundRule(document.body))
        throw Error("Document already has refund rules");
    return { ...document, body: normalizeSource(document.body).trimEnd() + "\n\n## Automated refund review\n\nThe structured conditions below are authoritative for automated duplicate-charge review. Other cases require human review.\n\n" + fence + "support-refund\n" + JSON.stringify(validateRefundRule(rule), null, 2) + "\n" + fence + "\n" };
}
export const ruleJSON = (rule: RefundRule) => JSON.stringify(validateRefundRule(rule));
export async function verifiedRule(body: string, hash: string, projection: string) {
    if (await digest(normalizeSource(body)) !== hash)
        return;
    const parsed = extractRefundRule(body);
    return parsed && ruleJSON(parsed.rule) === projection ? parsed : undefined;
}
