import { list } from "../db/store";
import { calculateFormula } from "../domain/formula";
import type { FormulaFields } from "../domain/formula";
import type { Metric } from "../domain/metrics";

const fieldsByName={
  forbrug:"spend",
  eksponeringer:"impressions",
  klik:"clicks",
  ordrer:"orders",
  nettoomsaetning:"revenue",
  besoeg:"scans",
} as const;
type RequiredMetrics=Record<(typeof fieldsByName)[keyof typeof fieldsByName],Metric>;
type FormulaSnapshot={id:string;name:string;version:number;expression:string;value:string|null;unit:string|null;reason:string|null;engineVersion:number};

export function canonicalFormulaFields(metrics:RequiredMetrics):FormulaFields {
  return Object.fromEntries(Object.entries(fieldsByName).map(([name,key])=>[
    name,{value:metrics[key].value,unit:metrics[key].unit},
  ]));
}

export async function captureFormulaVersions(metrics:RequiredMetrics) {
  const entries=await list("setting",{filters:{kind:"formula"},limit:100});
  const fields=canonicalFormulaFields(metrics);
  return entries.flatMap<FormulaSnapshot>(record=>{
    const expression=record.data.expression;
    if(typeof expression!=="string" || record.data.active===false) return [];
    const definition={id:record.id,name:String(record.data.name),version:record.version,expression};
    try {
      const {value,unit,reason,formulaVersion}=calculateFormula(expression,fields);
      return [{...definition,value,unit,reason,engineVersion:formulaVersion}];
    } catch {
      return [{...definition,value:null,unit:null,reason:"Formlens felter eller enheder passer ikke til udsnittet.",engineVersion:1}];
    }
  });
}
