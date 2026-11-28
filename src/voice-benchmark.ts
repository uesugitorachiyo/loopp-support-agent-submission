export const lookupName = "lookup_demo_case";
export const lookupDescription = "Look up the status of a fictional support case without changing it.";
export const lookupInstruction = "For demo case status, call lookup_demo_case with the spoken case ID before reporting a result. Never claim to change an account or perform a transaction.";
export const lookupParameters = {
  type: "object",
  properties: { case_id: { type: "string", description: "Case identifier, such as LP-1042" } },
  required: ["case_id"],
  additionalProperties: false
} as const;

export function lookupDemoCase(value: unknown) {
  const candidate = typeof value === "string" ? value.trim().toUpperCase() : "";
  const caseId = /^LP-\d{4}$/.test(candidate) ? candidate : null;
  const found = caseId === "LP-1042";
  return { caseId, found, result: found ? { case_id: caseId, status: "awaiting review" } : { error: "case_not_found" } };
}
