import {installWorkflowFixture} from "./workflow-setup.ts";
import {DatabaseSync} from "node:sqlite";
import {DemoWorkflow} from "../../src/workflow/store.ts";
import {ingestPolicies,newMeter} from "../../src/policy/store.ts";
import corpus from "../../src/policy/corpus.json" with {type:"json"};

export const actor="50000000-0000-4000-8000-000000000001";
export async function workflowFixture(fixture){
  const db=new DatabaseSync(":memory:");
  const binding={prepare(sql){let args=[];return{bind(...values){args=values;return this;},execute(){const statement=db.prepare(sql);return{results:statement.columns().length?statement.all(...args):(statement.run(...args),[]),meta:{}};},async all(){return this.execute();},async first(){return this.execute().results[0]??null;},async run(){return this.execute();}};},async batch(statements){db.exec("BEGIN");try{const results=statements.map(statement=>statement.execute());db.exec("COMMIT");return results;}catch(error){db.exec("ROLLBACK");throw error;}}};
  const installation=await installWorkflowFixture(binding,actor,()=>Date.parse("2026-11-24T12:00:00Z"),fixture);
  const service=new DemoWorkflow(binding,actor,()=>Date.parse("2026-11-24T12:00:00Z"));
  await service.initialize();
  return{db,service,binding,documents:installation.documents,count:table=>db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,close:()=>db.close()};
}
