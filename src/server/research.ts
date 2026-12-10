import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { get, list, patch } from "../db/store";
import type { RecordData } from "../db/store";
import { Amount, dateAdd, mediaMetrics } from "../domain/metrics";
import { AppError, appAsOf, scopeFor } from "./contracts";
import type { Fields } from "./contracts";
import { assertArtifactInput } from "./model-input";
import { lockModelTrainingSources } from "./model-freshness";
import { businessMetric, scopeFacts } from "./marketing";
import { canonical, digest } from "./files";

const select=(data:Fields,keys:string[])=>Object.fromEntries(keys.filter(key=>data[key]!==undefined).map(key=>[key,data[key]]));
const clean=(data:unknown)=>JSON.parse(JSON.stringify(data)) as Fields;
const modelKeys=["fixture","fixtureWeeks","dataset","dailyDataset","policy","specification","profile","experimentEvidence","artifactId"];
const scenarioKeys=["type","budget","channels","currency","minorUnits","objective","modelArtifact","modelInputChecksum","baselineSnapshot","allowDiagnostic","horizonWeeks","startWeek","weekWeights","geos","gapNoDelivery","gridPoints","intervalLevel"];
const experimentKeys=["method","baseline","mde","alpha","power","margin","sd","unit","outcomeType","treatment","control","treatmentShare","seed","rows","guardrails","eligibilityRule","eligibleUnitTotal","ratioAlpha","maxContamination","maturesAt","bootstrapDraws","permutationDraws","targetGeo","postStart","maxPreRelativeRmse","before","after","study","currency","planningUnit","clusterSize","icc","minimumUnits","preregistration","amendedAfterRegistration"];
export const methodSchema=z.enum(["binary","revenue","exclusion","cluster","matched_geo","landing_ab","before_after","platform_lift"]);
const designs=new Set(["method","baseline","mde","alpha","power","margin","sd","unit","outcomeType","treatmentShare","seed","guardrails","eligibilityRule","eligibleUnitTotal","ratioAlpha","maxContamination","maturesAt","targetGeo","postStart","currency","planningUnit","clusterSize","icc","hypothesis","intervention","population","primaryKpi","observationWindow"]);

export async function preregister(row:RecordData,version:number,key?:string) {
  if(row.data.preregistration) throw new AppError("preregistered","Den låste forsøgsplan er allerede gemt.",409);
  const design=select(row.data,[...designs]);
  const method=methodSchema.parse(design.method);
  if(!["before_after","platform_lift"].includes(method) && (typeof row.data.hypothesis!=="string"||!row.data.hypothesis.trim())) throw new AppError("validation_error","Tilføj en hypotese før præregistrering.");
  return patch("experiment",row.id,version,{status:"designed",preregistration:{version,design,checksum:digest(canonical(design)),registeredAt:new Date().toISOString()}},{key});
}
export async function experimentalInput(row:RecordData,input:Fields,mode:string,op:"design"|"analyse") {
  const merged={...row.data,...input};
  const payload=select(merged,experimentKeys);
  methodSchema.parse(payload.method);
  if(op==="analyse") {
    if(!payload.rows && !["before_after","platform_lift"].includes(String(payload.method))) {
      const observations=await list("experiment_observation",{filters:{experimentId:row.id},limit:5000});
      if(observations.length) payload.rows=observations.map(x=>({unit:x.data.unitId??x.data.unit,group:x.data.group,outcome:x.data.value??null,observedDays:x.data.observedDays,contaminated:x.data.contaminated,...(payload.method==="matched_geo"?{geo:x.data.geo,week:x.data.date,outcome:x.data.value}:{})}));
    }
    payload.asOf=appAsOf(mode);
    if(!payload.maturesAt&&typeof row.data.maturedOn==="string") payload.maturesAt=Temporal.PlainDate.from(row.data.maturedOn).toZonedDateTime({timeZone:"Europe/Copenhagen",plainTime:"00:00"}).toInstant().toString();
    if(!payload.maturesAt&&typeof row.data.to==="string") payload.maturesAt=Temporal.PlainDate.from(z.iso.date().parse(row.data.to))
      .add({days:1}).toZonedDateTime("Europe/Copenhagen").toInstant().toString();
  }
  if(row.data.preregistration && typeof row.data.preregistration==="object") {
    const locked=row.data.preregistration as Fields;
    payload.preregistration=locked;
    payload.amendedAfterRegistration=digest(canonical(select(merged,[...designs])))!==locked.checksum;
    if (op==="analyse"&&input.method!==undefined&&input.method!==row.data.method) throw new AppError("validation_error","Gem en ændret metode i forsøgsplanen, før den bruges.");
  }
  return clean(payload);
}
export async function prepareModelInput(input:Fields,mode:string) {
  const selected=select(input,modelKeys);
  assertArtifactInput(selected,mode);
  if(selected.fixture || selected.dataset || selected.dailyDataset) return clean(selected);
  const settings=(await list("setting",{filters:{kind:"model_policy"},limit:1}))[0]?.data;
  if(settings?.policy&&!selected.policy) selected.policy=settings.policy;
  const asOf=appAsOf(mode);
  const requested=input.scope&&typeof input.scope==="object"?input.scope:{};
  const scope=scopeFor(requested,asOf);
  const scopeWithHistory=Object.keys(requested).length?scopeFor(requested,asOf):{...scope,from:dateAdd(scope.to,-1098)};
  const facts=await scopeFacts(scopeWithHistory,mode);
  if(!facts.media.length&&!facts.business.length) return selected;
  const channels=[...new Set(facts.media.filter(x=>x.funding!=="grant_credit"&&x.channel&&x.channel!=="unknown").map(x=>x.channel!))].slice(0,24);
  if(!channels.length) return selected;
  const firstMonday=Temporal.PlainDate.from(facts.scope.from);
  let day=firstMonday.add({days:(8-firstMonday.dayOfWeek)%7}).toString();
  const rows:Fields[]=[];
  const field=input.kpi==="orders"?"orders":"revenue";
  while(dateAdd(day,6)<=facts.scope.to) {
    const through=dateAdd(day,6);
    const weeklyScope={...facts.scope,from:day,to:through};
    const spend:Fields={};
    const media:Fields={};
    const rowsThisWeek=facts.media.filter(r=>r.date>=day&&r.date<=through);
    const outcome=businessMetric(facts.business.filter(r=>r.date>=day&&r.date<=through),field,weeklyScope);
    for(const channel of channels) {
      const dayRows=rowsThisWeek.filter(row=>row.channel===channel);
      const covered=new Set(dayRows.filter(row=>row.spend!==null&&row.quality==="ok").map(row=>row.date)).size===7;
      const count=mediaMetrics(dayRows,{...weeklyScope,channel,funding:"cash",currency:"DKK"});
      spend[channel]=covered&&count.spend.value!==null?Number(count.spend.value):null;
      media[channel]=covered&&count.impressions.value!==null?Number(count.impressions.value):null;
    }
    const complete=outcome.value!==null&&channels.every(channel=>spend[channel]!==null&&media[channel]!==null);
    rows.push({week:day,geo:"national",kpi:outcome.value===null?null:Number(outcome.value),currency:"DKK",media,spend,coverage:complete?"complete":"partial"});
    day=dateAdd(day,7);
  }
  const connected=facts.connections.some(x=>x.data.provider==="tickets"&&x.data.liveVerified===true&&x.data.kpiVerified===true);
  const id=digest(canonical({scope:facts.scope,snapshots:facts.coverage.map(x=>x.id),field,rows}));
  selected.dataset={kpi:field==="orders"?"orders":"net_revenue",kpiType:field==="orders"?"count":"revenue",kpiVerified:mode==="demo"||connected,currency:"DKK",channels,rows,scope:"national",snapshotId:id,sourceRefs:[...new Set(facts.coverage.map(entry=>entry.source))].slice(0,30),evidenceMode:mode==="demo"?"synthetic":"production"};
  const trainingSources=lockModelTrainingSources(selected.dataset,facts.scope,facts.media,facts.business);
  return clean({...selected,trainingSources});
}
export async function prepareScenario(row:RecordData|null,overrides:Fields,mode:string) {
  const input={...(row?.data??{}),...overrides};
  const payload=select(input,scenarioKeys);
  if(input.type==="model") {
    const artifact=typeof input.modelArtifact==="string"?input.modelArtifact:input.modelId;
    if(!z.uuid().safeParse(artifact).success) throw new AppError("data_not_ready","Vælg et færdigt modelresultat før simulering.");
    const model=(await get("model",String(artifact)))??(await list("model")).find(item=>item.data.modelArtifact===artifact);
    if(!model||model.archivedAt||model.data.status==="stale"||!model.data.modelArtifact) throw new AppError("data_not_ready","Modellen mangler et anvendeligt artefakt.");
    if (model.data.status!=="validated" && (mode==="production" || input.allowDiagnostic!==true)) throw new AppError("data_not_ready","Modeldiagnostikken afventer gennemgang. I demo kan resultatet åbnes som en diagnostisk simulering.");
    payload.modelArtifact=model.data.modelArtifact;
    payload.modelInputChecksum=model.data.inputChecksum;
  }
  return {input:clean(payload),recordId:row?.id??null,version:row?.version??null};
}
export async function modelTimeline(raw:unknown,mode:string) {
  const {scope,media,business,asOf}=await scopeFacts(raw,mode);
  const channels=[...new Set(media.map(x=>x.channel).filter((x):x is string=>!!x))];
  const timeline=Array.from({length:Temporal.PlainDate.from(scope.from).until(scope.to).days+1},(_,i)=>dateAdd(scope.from,i)).map(date=>{
    const options={...scope,from:date,to:date};
    const values=channels.map(channel=>{const result=mediaMetrics(media,{...options,channel,funding:"cash",currency:"DKK"});return {channel,spend:result.spend.value??result.spend.observedSubtotal??null,impressions:result.impressions.value};});
    return {date,channels:values,revenue:businessMetric(business.filter(row=>row.date===date),"revenue",options).value};
  });
  return {scope,asOf,timeline,channels,context:(await list("context")).filter(item=>String(item.data.date)>=scope.from&&String(item.data.date)<=scope.to)};
}
export function observedTotal(values:(string|null)[]) {
  return values.every(v=>v===null)?null:values.reduce<InstanceType<typeof Amount>>((sum,val)=>sum.plus(val??0),new Amount(0)).toString();
}
