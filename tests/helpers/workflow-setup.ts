// Explicit local/test fixture installation. Never imported by the production Worker.
import defaultFixture from "../../fixtures/workflow/default.json" with { type: "json" };
import { DemoWorkflow } from "../../src/workflow/store.ts";
import { validReference } from "../../src/workflow/references.ts";
import { withRefundRule, validateRefundRule } from "../../src/policy/refund-rules.ts";
import { ingestPolicies, newMeter } from "../../src/policy/store.ts";
export const workflowFixtureData = defaultFixture;
export async function installWorkflowFixture(db: D1Database, actor: string, now = Date.now, fixture = defaultFixture) {
    const workflow = new DemoWorkflow(db, actor, now);
    await workflow.initialize();
    const rule = validateRefundRule(fixture.rule);
    const documents = [...fixture.additionalPolicies, withRefundRule(fixture.policy, rule)];
    // No embedding or real AI is needed for deterministic fixture installation.
    await ingestPolicies({ POLICY_DB: db, AI: { run() { throw Error("Unexpected fixture AI call"); } } as unknown as Ai }, documents, new Date(now()).toISOString().slice(0, 10), newMeter());
    if (fixture.account.ruleSet !== rule.ruleSet || !fixture.cases.every(c => validReference(c.caseId) && validReference(c.orderReference) && Number.isSafeInteger(c.amount) && c.amount > 0 && Number.isInteger(c.chargeAgeDays) && c.chargeAgeDays >= 0))
        throw Error("Invalid explicit workflow fixture");
    await db.batch([
        db.prepare("INSERT OR IGNORE INTO loopp_demo_accounts (actor,tier,contract_status,rule_set) VALUES (?,?,?,?)").bind(actor, fixture.account.tier, fixture.account.contractStatus, fixture.account.ruleSet),
        ...fixture.cases.map(c => db.prepare("INSERT OR IGNORE INTO loopp_demo_cases VALUES (?,?,?,?,?,?,?,?,?,?,?)").bind(actor, c.caseId, c.orderReference, c.originalCharge, c.duplicateCharge, c.amount, c.currency, new Date(now() - c.chargeAgeDays * 86400000).toISOString().slice(0, 10), c.verified, c.duplicateVerified, c.revision))
    ]);
    return { workflow, documents };
}
