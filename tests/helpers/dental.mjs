import { DatabaseSync } from "node:sqlite";
import { DentalStore } from "../../src/dental/store.ts";
import { defaults, people } from "../../src/dental/domain.ts";

// Use SQLite's actual constraints, transactions and rollback with D1's asynchronous calling convention.
export function dentalFixture() {
  const db=new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  const binding={
    prepare(sql) {
      let args=[];
      return {
        bind(...values){args=values;return this;},
        execute() {
          const stmt=db.prepare(sql);
          return {results:stmt.columns().length ? stmt.all(...args) : (stmt.run(...args),[]),meta:{}};
        },
        async first(){return this.execute().results[0] ?? null;},
        async all(){return this.execute();},
        async run(){return this.execute();}
      };
    },
    async batch(statements) {
      db.exec("BEGIN");
      try {const result=statements.map(s=>s.execute());db.exec("COMMIT");return result;}
      catch(e){db.exec("ROLLBACK");throw e;}
    }
  };
  async function store(patientId=people.demo_actor_selection.default_patient_id,conversationId=crypto.randomUUID(),now=()=>new Date(defaults.clock.fixture_now)) {
    const service=new DentalStore(binding,{patientId,conversationId},now);
    await service.initialize(); return service;
  }
  return {db,binding,store,close:()=>db.close()};
}

import { readFile } from "node:fs/promises";
import manifest from "../../fixtures/dental/policy_manifest.json" with { type:"json" };
import { ingestPolicies,newMeter } from "../../src/policy/store.ts";
import { normalizeSource } from "../../src/policy/chunks.ts";

export async function dentalDocuments() {
  return Promise.all(manifest.policies.map(async entry=>{
    const body=normalizeSource(await readFile(new URL("../../"+entry.source_path_from_repo_root,import.meta.url),"utf8"));
    return {id:entry.policy_id,title:/^# (.+)$/m.exec(body)[1],version:entry.version,effectiveFrom:entry.effective_from_local_date,effectiveTo:null,body};
  }));
}
export async function bookingEvidence(f,store,documents) {
  const v=await store.verify();
  const rows=await ingestPolicies({POLICY_DB:f.binding},documents ?? await dentalDocuments(),"2026-11-30",newMeter());
  const plan=v.membership.effective_plan;
  // Deterministically select actual published passages for store-layer tests. No vector or model call.
  const headings=[plan==="general"?"Booking window and eligibility":"Active membership and booking window","Duration, calendar and resources","Concrete confirmation"];
  const sources=headings.map(h=>rows.active.find(c=>c.heading===h));
  return store.saveEvidence({evidence_id:crypto.randomUUID(),effective_plan:plan,rules_id:v.rules_id,rules_version:v.rules_version,usable_for_booking:true,sources});
}
