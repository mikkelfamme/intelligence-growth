import { expect, test } from "vitest";
import { create, get, patch } from "../../src/db/store";
import { generateReport } from "../../src/server/reporting";
import { makeDecision } from "../../src/server/workspace-service";

test("G10 keeps the original formula version and value with decisions and reports",async()=>{
  const field=await create("setting",{name:"Historisk formel",kind:"formula",expression:"1 + 2"});
  const action=await create("action",{title:"Afprøv en gemt formel",status:"new"});
  const scope={from:"2026-11-01",to:"2026-11-23"};
  const decision=await makeDecision(action,{version:action.version,selection:"Behold resultatet",rationale:"Behold beregningsdefinitionen med beslutningen.",followUpDays:[],scope},"test");
  const report=await generateReport({template:"weekly",title:"Formelrapport",scope},"test");
  await patch("setting",field.id,field.version,{expression:"2 + 4"});
  const updated=await generateReport({template:"weekly",title:"Ændret formel",scope},"test");
  expect((await get("report",report.id))?.data.formulas).toEqual(expect.arrayContaining([expect.objectContaining({id:field.id,version:1,value:"3"})]));
  expect(updated.data.formulas).toEqual(expect.arrayContaining([expect.objectContaining({id:field.id,version:2,value:"6"})]));
  expect(decision.decision.data.formulas).toEqual(expect.arrayContaining([expect.objectContaining({id:field.id,version:1,value:"3"})]));
});
