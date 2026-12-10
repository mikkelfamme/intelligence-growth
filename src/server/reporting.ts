import { z } from "zod";
import { create, get, list } from "../db/store";
import { readCoverage } from "../db/facts";
import type { RecordData } from "../db/store";
import { budgetEconomicImpact, spendAssessmentMetrics } from "../domain/budget";
import { seoCheckLabel } from "../domain/seo-checks";
import { isRetiredAction, isRetiredReport } from "../domain/workspace-visibility";
import { AppError, scopeFor, appAsOf, localDay } from "./contracts";
import type { Fields } from "./contracts";
import { captureFormulaVersions } from "./formula-snapshots";
import { calculatePage, forecastFor, funnelOverview, overview, recordName, scopeFacts } from "./marketing";
import { canonical, reportMarkdown, reportPdf, reportXlsx } from "./files";
import type { ReportContent, ReportSection } from "./files";

const definitions={
  base:["Samlet annonceforbrug omfatter sammenlignelige beløb i samme valuta.","Ordretal kommer fra billetsystemet, når tal er tilgængelige.","Google Ads og Meta rapporterer selv, hvilke resultater de tilskriver deres annoncer."],
  budget:["Planlagt indtil nu er den del af budgettet, der er sat af til de afsluttede dage.","Skønnet viser, hvad hele perioden kan ende på, hvis forbruget fortsætter i samme takt.","Beløb, du allerede har bundet i aftaler, trækkes fra det, der er tilbage til nye udgifter."],
  journeys:["Simulationen bruger frosne hændelser og den valgte grafversion.","En kompileret kladde, udleveret hændelse, levering og afmelding er forskellige tilstande."],
};
const template=z.enum(["weekly","budget","campaign","seo","journey"]);
const titles:Record<z.infer<typeof template>,string>={weekly:"Personligt ugeoverblik",budget:"Budgetgennemgang",campaign:"Kampagnegennemgang",seo:"SEO-status",journey:"Gæsterejserapport"};

function tableFrom(data:RecordData[],title:string,columns:string[],row:(x:RecordData)=>unknown[]):ReportSection {
  return {title,columns,rows:data.map(row)};
}
export async function generateReport(input:Fields,mode:string,key?:string) {
  const selected=template.parse(input.template??"weekly");
  const asOf=appAsOf(mode);
  const scope=scopeFor(input.scope??input,asOf);
  const facts=await scopeFacts(scope,mode);
  const kinds:Record<typeof selected,string[]>={
    weekly:["action","decision"],budget:["budget"],campaign:["campaign"],seo:input.objectId?["seo_check","seo_plan"]:["seo_check"],
    journey:["journey","journey_release","journey_journal","journey_run","journey_simulation"],
  };
  const byKind:Record<string,RecordData[]>=Object.fromEntries(await Promise.all(kinds[selected].map(async kind=>[kind,await list(kind,{limit:250})])));
  const narrow=(kind:string)=>{
    const records=byKind[kind]??[];
    return records.filter(row=>(!input.objectId || row.id===input.objectId || row.data.objectId===input.objectId)&&
      (kind!=="action"||!isRetiredAction(row.data))&&
      (kind!=="budget"||(String(row.data.from)<=scope.to&&String(row.data.to)>=scope.from))&&
      Object.entries({product:scope.product,market:scope.market,channel:scope.channel}).every(([key,value])=>!value||row.data[key]===value||(!row.data[key]&&!["budget","campaign"].includes(kind))));
  };
  const sections:ReportSection[]=[];
  const extra:string[]=[];
  const limitations:string[]=[];
  const relatedSnapshots: { id: string; label: string }[]=[];
  const evidence:[string,string|null,string][]=[["Kontantforbrug",facts.metrics.spend.value,facts.metrics.spend.status],["Forretningsomsætning",facts.metrics.revenue.value,facts.metrics.revenue.status],["Ordrer",facts.metrics.orders.value,facts.metrics.orders.status]];
  if(selected==="weekly") {
    const summary=await overview(scope,mode);
    sections.push({title:"Periodens nøgletal",columns:["Nøgletal","Værdi","Dækning"],rows:evidence});
    sections.push(tableFrom(narrow("action"),"Handlinger",["Titel","Status","Frist","Begrundelse"],row=>[recordName(row),row.data.status,row.data.dueDate,row.data.description]));
    sections.push(tableFrom(narrow("decision"),"Beslutninger",["Beslutning","Begrundelse","Opfølgning"],row=>[row.data.selection,row.data.rationale,row.data.followUpDates]));
    if(summary.incompleteDay) limitations.push("Perioden omfatter en endnu uafsluttet dag.");
  } else if(selected==="budget") {
    const budgets=await Promise.all(narrow("budget").map(async row=>({row,result:await forecastFor(row,mode)})));
    sections.push({title:"Budget og forbrug",columns:["Budget","Valuta","Brugt indtil nu","Planlagt indtil nu","Skøn for hele perioden","Tilbage til nye udgifter","Status"],rows:budgets.map(({row,result})=>[recordName(row),row.data.currency,result.spend,result.plannedToDate,result.projectedTotal,result.disposableRemaining,result.status])});
    for(const {row} of budgets) {
      const impact=budgetEconomicImpact(row.data);
      if(!spendAssessmentMetrics.some(([key])=>impact[key]!==null)) continue;
      sections.push({title:`Økonomisk effekt · ${recordName(row)}`,columns:["Opgørelse","Værdi","Valuta"],
        rows:[...spendAssessmentMetrics.map(([key,label])=>[label,impact[key],row.data.currency]),
          ["Dokumenteret udgiftsbesparelse",impact.documentedSaving,row.data.currency],
          ["Ændring i dækningsbidrag efter marketing",impact.netContributionChange,row.data.currency],
          ["Budgetversion",`${row.version} · ${row.data.from} til ${row.data.to}`,null],
          ...(impact.assumptions??[]).map(value=>["Antagelse",value,null]),
          ...(impact.observedEvidence?[["Kilde til udgiftsændringen",impact.observedEvidence,null]]:[])],
      });
    }
    extra.push(...definitions.budget);
  } else if(selected==="campaign") {
    const funnel=await funnelOverview(scope,mode);
    sections.push(tableFrom(narrow("campaign"),"Kampagneklassifikation",["Kampagne","Produkttype","Kanal","Funnelrolle"],row=>[recordName(row),row.data.product,row.data.channel,row.data.primary]));
    sections.push({title:"Investeringsfordeling",text:[canonical(funnel.groups)]});
  } else if(selected==="seo") {
    const checks=narrow("seo_check").filter(({data})=>typeof data.scheduledDate==="string"&&data.scheduledDate>=scope.from&&data.scheduledDate<=scope.to);
    checks.sort((left,right)=>String(left.data.scheduledDate).localeCompare(String(right.data.scheduledDate)));
    sections.push(tableFrom(checks,"Sidetjek og analyser",["Opgave","Adresse","Dato","Type","Status"],row=>[recordName(row),row.data.url,row.data.scheduledDate,seoCheckLabel(row.data.taskType),row.data.status==="done"?"Færdig":"Planlagt"]));
    const plans=narrow("seo_plan");
    if(plans.length) {
      sections.push({title:"Tidligere publiceringsplaner",columns:["Side","Kanal","Planlægningsmål","Anbefalet vindue fra","Seneste anbefalede dato","Minimum","Planstatus","Faktisk status"],rows:plans.flatMap(row=>calculatePage(row,asOf).channels.map(line=>[recordName(row),line.name,line.target,line.recommendedStart,line.recommendedEnd,line.minimum,line.plannedStatus,line.actualStatus]))});
      sections.push(tableFrom(plans,"Tekniske observationer fra tidligere publiceringsplaner",["Side","HTML","Inspektion","Opfølgning"],row=>[row.data.url,row.data.pageCheck,row.data.inspection,row.data.followUp]));
    }
  } else if(selected==="journey") {
    const journeys=narrow("journey");
    const names=new Map(journeys.map(row=>[row.id,recordName(row)]));
    const inScope=(value: unknown)=>{
      const parsed=z.iso.datetime({offset:true}).safeParse(value);
      if(!parsed.success) return false;
      const day=localDay(parsed.data).toString();
      return day>=scope.from&&day<=scope.to;
    };
    const forJourney=(kind:string)=>byKind[kind].filter(row=>typeof row.data.journeyId==="string"&&names.has(row.data.journeyId));
    const label=(row:RecordData)=>names.get(String(row.data.journeyId));
    const releases=forJourney("journey_release");
    sections.push(tableFrom(releases,"Tilknyttede flowversioner ved rapporttidspunktet",["Rejse","Version","Meddelelsestrin","Providerstatus"],
      row=>[label(row),row.data.journeyVersion,row.data.nodeId,row.data.status]));
    sections.push(tableFrom(forJourney("journey_simulation").filter(row=>inScope(row.data.asOf)),"Simulationer med frosset tid",["Rejse","Version","Tidspunkt","Grundlag","Startet","Kvalificeret","Ekskluderet","Afventer","Udfald"],
      row=>{
        const summary=(row.data.summary??{}) as Fields;
        return [label(row),row.data.journeyVersion,row.data.asOf,row.data.source,summary.triggered,summary.eligible,summary.excluded,summary.waiting,summary.outcomes];
      }));
    const actual=forJourney("journey_run").filter(row=>inScope(row.data.evaluatedAt));
    const eventCounts=actual.reduce((counts,row)=>{
      const key=String(row.data.journeyId);
      const result=counts.get(key)??{running:0,excluded:0,accepted:0,uncertain:0};
      if(row.data.state==="waiting") result.running++;
      if(row.data.state==="excluded") result.excluded++;
      const delivery=z.array(z.object({state:z.string()})).safeParse(row.data.delivery);
      if(delivery.success) for(const item of delivery.data) {
        if(item.state==="provider_accepted") result.accepted++;
        if(item.state==="external_result_unknown") result.uncertain++;
      }
      counts.set(key,result);
      return counts;
    },new Map<string,{running:number;excluded:number;accepted:number;uncertain:number}>());
    sections.push({title:"Aggregerede afviklinger og overdragelser",columns:["Rejse","Afventer","Ekskluderet","Triggerhændelse modtaget","Resultat til afstemning"],
      rows:[...eventCounts].map(([id,count])=>[names.get(id),count.running,count.excluded,count.accepted,count.uncertain])});
    const journal=forJourney("journey_journal").filter(row=>row.data.action!=="handoff"&&inScope(row.data.claimedAt));
    sections.push(tableFrom(journal,"Ændringskvitteringer",["Rejse","Version","Handling","Tilstand","Providerstatus"],
      row=>[label(row),row.data.journeyVersion,row.data.action,row.data.state,(row.data.receipt as Fields|undefined)?.providerStatus]));
    const flowIds=new Map(releases.flatMap(row=>{
      const providerId=(row.data.binding as Fields|undefined)?.providerId;
      return typeof providerId==="string"?[[providerId,label(row)] as const]:[];
    }));
    const reportsSchema=z.array(z.object({
      kind:z.string(),dateBasis:z.literal("send_date"),
      results:z.array(z.object({
        groupings:z.object({flow_id:z.string().optional()}),
        statistics:z.object({delivered:z.number().nullable().optional(),unsubscribes:z.number().nullable().optional(),conversions:z.number().nullable().optional()}),
      })),
    }));
    const providerSnapshots=await readCoverage({source:"klaviyo",from:scope.from,to:scope.to,limit:100});
    const snapshot=providerSnapshots.find(entry=>entry.start===scope.from&&entry.end===scope.to&&reportsSchema.safeParse(entry.fields.reports).data?.some(report=>report.kind==="flow"));
    if(snapshot) {
      const reports=reportsSchema.parse(snapshot.fields.reports);
      const rows=reports.filter(report=>report.kind==="flow").flatMap(report=>report.results).filter(row=>row.groupings.flow_id&&flowIds.has(row.groupings.flow_id));
      if(rows.length) {
        sections.push({title:"Klaviyo pr. udsendelsesdato",columns:["Rejse","Leveret","Afmeldt","Platformstilskrevne konverteringer"],
          rows:rows.map(row=>[flowIds.get(row.groupings.flow_id!),row.statistics.delivered,row.statistics.unsubscribes,row.statistics.conversions])});
        relatedSnapshots.push({id:snapshot.id,label:`Klaviyo · udsendelsesdato · snapshot ${snapshot.id}`});
      } else limitations.push("Det dækkende Klaviyo-udtræk indeholder ingen valgte flows.");
    } else limitations.push("Levering og afmeldinger afventer et Klaviyo-rapportudtræk for den valgte periode.");
    if(["journey_release","journey_journal","journey_run","journey_simulation"].some(kind=>byKind[kind].length>=250)) {
      limitations.push("Rapportens afviklingsgrundlag er afgrænset til 250 tilgængelige registreringer pr. type.");
    }
    extra.push(...definitions.journeys);
  }
  if(!sections.some(x=>x.rows?.length||x.text?.length)) limitations.push("Udsnittet indeholder ingen relevante registreringer.");
  if(facts.metrics.spend.status!=="ok") limitations.push(`Medieforbrug: ${facts.metrics.spend.reason??facts.metrics.spend.status}.`);
  if(facts.metrics.orders.status!=="ok") limitations.push("Verificerede billetordrer mangler eller dækker kun en del af perioden.");
  if(mode==="demo") limitations.push("Demonstrationsdata med deterministiske fixtures.");
  const formulas=await captureFormulaVersions(facts.metrics);
  if(formulas.length) sections.push({title:"Gemte formler",columns:["Navn","Version","Formel","Værdi","Enhed","Dækning"],rows:formulas.map(formula=>[formula.name,formula.version,formula.expression,formula.value,formula.unit,formula.reason??"Komplet"])});
  const title=typeof input.title==="string"&&input.title.trim()?input.title.trim().slice(0,250):titles[selected];
  const report:ReportContent={title,preparedAt:asOf,dataMode:mode,scope,sections,definitions:[...definitions.base,...extra],
    sources:[...facts.coverage.map(x=>`${x.source} · ${x.start} til ${x.end} · snapshot ${x.id}`),...relatedSnapshots.map(item=>item.label)],limitations};
  return create("report",{name:title,template:selected,contents:JSON.parse(JSON.stringify(report)),scope,formulas,snapshotIds:[...new Set([...facts.coverage.map(x=>x.id),...relatedSnapshots.map(item=>item.id)])]},{key});
}
export async function downloadReport(id:string,format:string) {
  const row=await get("report",id);
  if(!row||!row.data.contents||row.archivedAt||isRetiredReport(row.data)) throw new AppError("not_found","Rapporten findes ikke.",404);
  const report=row.data.contents as ReportContent;
  if(format==="md") return {body:reportMarkdown(report),mime:"text/markdown; charset=utf-8",name:`rapport-${id}.md`};
  if(format==="xlsx") return {body:await reportXlsx(report),mime:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",name:`rapport-${id}.xlsx`};
  if(format==="pdf") return {body:await reportPdf(report),mime:"application/pdf",name:`rapport-${id}.pdf`};
  throw new AppError("validation_error","Vælg PDF, Excel eller Markdown.");
}
