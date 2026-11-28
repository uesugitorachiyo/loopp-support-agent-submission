// IDs are opaque, case-sensitive data. These bounds are safety constraints,
// not customer-specific prefixes. Unlabelled IDs need a separator and digit.
export const REFERENCE_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$";
export const validReference = (value: unknown): value is string => typeof value === "string" && new RegExp(REFERENCE_PATTERN).test(value);
export function extractReferences(text: string): {
    caseId: string;
    orderReference: string;
} | undefined {
    const token = "([A-Za-z0-9][A-Za-z0-9_-]{0,63})(?![A-Za-z0-9_-])";
    const labeled = (label: string) => [...text.matchAll(new RegExp("\\b" + label + "\\s*[:#]?\\s+" + token, "gi"))].map(match => match[1]);
    const cases = [...new Set(labeled("case(?:\\s+id)?"))], orders = [...new Set(labeled("order(?:\\s+(?:id|reference))?"))];
    const tokens = [...new Set([...text.matchAll(/\b[A-Za-z0-9][A-Za-z0-9_-]{0,63}\b/g)].map(m => m[0]).filter(v => /[-_]/.test(v) && /\d/.test(v)))];
    const all = [...new Set([...cases, ...orders, ...tokens])];
    if (cases.length > 1 || orders.length > 1 || all.length !== 2)
        return;
    const caseId = cases[0] ?? all.find(v => v !== orders[0]), orderReference = orders[0] ?? all.find(v => v !== caseId);
    return caseId && orderReference && caseId !== orderReference && validReference(caseId) && validReference(orderReference) ? { caseId, orderReference } : undefined;
}
