import { sql } from "drizzle-orm";
import { z } from "zod";
import manifest from "../../package.json";
import { connection } from "../db/client";
import { readMode } from "../db/config";
import { create, createInTransaction, fingerprint, get, getInTransaction, list, patchInTransaction, withIdempotency } from "../db/store";
import type { RecordData } from "../db/store";
import { followUpDates } from "../domain/actions";
import { audienceExportPreview, audienceOverlap, audienceRuleSchema, cohortValue, evaluateAudience, overlapById } from "../domain/audiences";
import { isRetiredAction, isRetiredReport, isRetiredSetting } from "../domain/workspace-visibility";
import { internalAudienceCsv, previewAudienceDestination } from "../integrations/audience-export";
import { googleAdsExclusionCapability } from "../integrations/google-ads";
import { audienceBasis, audienceProfiles } from "./audience-source";
import { AppError, appAsOf, checkedObject, scopeFor, scopeSchema } from "./contracts";
import type { Fields } from "./contracts";
import { captureFormulaVersions } from "./formula-snapshots";
import { digest } from "./files";
import { authenticationConfigured, desktopProfile } from "./auth";
import { askAssistant } from "./assistant";
import { runAssistantRequest } from "./assistant-request";
import type { Evidence } from "./assistant";
import { scopeFacts, recordName } from "./marketing";
import { recentJobs } from "./queue";
import { listObservedExtracts } from "./observed-import";
import { workspaceLiveEnabled } from "./workspace-live";
import { workspaceCampaignAccounts, workspaceConfig, workspaceConfigError } from "../config/workspace";
import { displayName } from "../config/users";
import { initials } from "../domain/data-trust";
import { workerJobStatus } from "./job-runner";

const routeNames:Record<string,string>={action:"actions",budget:"budget",audience:"audiences",campaign:"campaigns",seo_check:"seo",keyword:"keywords",report:"reports",connection:"connections",setting:"settings"};
const clean=(data:unknown)=>JSON.parse(JSON.stringify(data)) as Fields;

export async function searchObjects(input:unknown) {
  const query=z.string().trim().min(1).max(120).parse(input);
  const matches=await Promise.all(Object.entries(routeNames).map(async ([kind,route])=>{
    const records=await list(kind,{search:query,limit:8});
    return records.filter(({data})=>{
      if(kind==="setting") return ["view","saved_view"].includes(String(data.kind))&&!isRetiredSetting(data);
      if(kind==="action") return !isRetiredAction(data);
      if(kind==="report") return !isRetiredReport(data);
      return true;
    }).map(row=>({id:row.id,kind,title:recordName(row),name:recordName(row),label:recordName(row),href:`/${route}?id=${row.id}${kind==="seo_check"?"&kind=check":""}`,route:`/${route}`}));
  }));
  return {items:matches.flat().slice(0,48)};
}

export async function runAudience(row:RecordData,input:Fields,mode:string,key?:string,context:"evaluation"|"export"="evaluation") {
  const rule=audienceRuleSchema.parse(input.rule??row.data.rule);
  const basis=await audienceBasis(rule,row.data,input,mode);
  const consentChecked=basis.source==="klaviyo"||row.data.requireConsent!==false;
  const response=evaluateAudience(rule,basis.profiles,basis.asOf,{
    purpose:String(row.data.purpose??"marketing"),channel:String(row.data.channel??"email"),requireConsent:consentChecked,
  });
  const {members,...result}=response;
  const publicData={...result,coverage:basis.status==="empty"?"complete":result.coverage,
    source:basis.source,sourceStatus:basis.status,segmentId:basis.segmentId??null,consentChecked,
    evidenceMode:mode==="demo"?"demo":basis.source==="klaviyo"&&["ready","empty"].includes(basis.status)?"provider":"local",
  };
  const data={audienceId:row.id,definitionVersion:row.version,...publicData,context,rule,
    draftRule:fingerprint(rule)!==fingerprint(audienceRuleSchema.parse(row.data.rule)),memberKeys:members.map((member)=>member.id)};
  const {db}=await connection();
  return db.transaction((tx)=>withIdempotency(tx,"audience-snapshot",key,{row:row.id,version:row.version,context,input},
    async ()=>{
      const snapshot=await createInTransaction(tx,"audience_snapshot",data);
      return {...publicData,snapshotId:snapshot.id};
    }));
}

async function savedAudienceSnapshot(row:RecordData) {
  const snapshots=await list("audience_snapshot",{filters:{audienceId:row.id,definitionVersion:row.version},limit:50});
  return snapshots.find((item)=>item.data.context!=="export"&&item.data.draftRule!==true)??null;
}

export async function latestAudienceEvaluation(row:RecordData) {
  const saved=await savedAudienceSnapshot(row);
  if(!saved) return null;
  const fields=new Set(["count","eligible","activatable","totalProfiles","excluded","unknown","consentUnknown","reasons",
    "asOf","definition","coverage","source","sourceStatus","segmentId","evidenceMode","consentChecked","purpose","channel"]);
  return {...Object.fromEntries(Object.entries(saved.data).filter(([name])=>fields.has(name))),snapshotId:saved.id};
}

async function latestAudience(id:string,mode:string) {
  const row=await get("audience",id);
  if(!row||row.archivedAt) throw new AppError("not_found","Målgruppen findes ikke.",404);
  const current=await savedAudienceSnapshot(row);
  if(current) return current.data;
  const result=await runAudience(row,{},mode);
  return (await get("audience_snapshot",result.snapshotId))!.data;
}
export async function audiencesOverlap(input:Fields,mode:string) {
  if(input.aId||input.bId) {
    const ids=z.object({aId:z.uuid(),bId:z.uuid()}).parse(input);
    const [first,second]=await Promise.all([latestAudience(ids.aId,mode),latestAudience(ids.bId,mode)]);
    if(first.asOf!==second.asOf || first.coverage==="missing" || second.coverage==="missing"
      || (first.source??"tickets")!==(second.source??"tickets")
      || !Array.isArray(first.memberKeys) || !Array.isArray(second.memberKeys)) return audienceOverlap(Number(first.count),Number(second.count));
    return overlapById(first.memberKeys,second.memberKeys,true);
  }
  return audienceOverlap(z.number().int().parse(input.a),z.number().int().parse(input.b),input.overlap==null?null:z.number().int().parse(input.overlap));
}
export async function audienceCohorts(input:Fields,mode:string) {
  return cohortValue(await audienceProfiles(mode),z.iso.datetime({offset:true}).parse(input.asOf??appAsOf(mode)));
}
export async function audienceExport(row:RecordData,input:Fields,mode:string,key?:string) {
  const destination=z.enum(["internal","google","meta","klaviyo"]).parse(input.destination==="google_ads"?"google":input.destination??"internal");
  const campaign=z.object({campaignId:z.uuid().optional(),campaignType:z.string().trim().max(100).optional()}).parse(input);
  const localCampaign=campaign.campaignId?await get("campaign",campaign.campaignId):null;
  if(campaign.campaignId&&(!localCampaign||localCampaign.archivedAt)) {
    throw new AppError("not_found","Den valgte kampagne er ikke tilgængelig.",404);
  }
  const recordedType=localCampaign?.data.campaignType??localCampaign?.data.advertisingChannelType;
  const campaignType=(typeof recordedType==="string"?recordedType:campaign.campaignType)?.toUpperCase();
  const channel=destination==="klaviyo"?"email":"ads";
  const scopedRow=destination==="internal"?row:{...row,data:{...row.data,channel,requireConsent:true}};
  const calculated=await runAudience(scopedRow,input,mode,key,"export");
  const summary={
    snapshotId:calculated.snapshotId,campaignType:campaignType??null,
    size:calculated.count,activatable:calculated.activatable,coverage:calculated.coverage,source:calculated.source,
    sourceStatus:calculated.sourceStatus,evidenceMode:calculated.evidenceMode,consentChecked:calculated.consentChecked,
    identifiedSpend:null,hypotheticalSavings:null,
    matchCount:null,reached:null,platformStatus:"not_submitted",verifiedApplied:false,
  };
  if(calculated.coverage==="missing") return {...summary,destination,status:"blocked",reasons:["Evaluér med et tilgængeligt datagrundlag før eksport."]};
  if(destination==="internal") {
    const file=await downloadAudienceExport(row,calculated.snapshotId);
    return {...summary,destination,status:"prepared",reasons:[],format:"CSV med pseudonyme subject_key",
      download_url:`/api/v1/audiences/${row.id}/exports/${calculated.snapshotId}/download`,checksum:digest(file.body)};
  }
  const approvedPurpose=row.data.approvedPurpose===true&&row.data.purpose==="marketing"&&row.data.channel===channel;
  const purposeReason="Registrér godkendt formål og tilladelse for denne destination og kanal.";
  if(destination==="klaviyo") {
    const connections=await list("connection",{filters:{provider:"klaviyo"},limit:20});
    const segmentCapability=z.object({segments:z.object({status:z.literal("verified")})});
    const segmentAccess=connections.some((entry)=>entry.data.source==="provider"&&segmentCapability.safeParse(entry.data.capabilities).success);
    const standard=audienceExportPreview({destination,size:calculated.count,activatable:calculated.activatable,
      capabilityVerified:segmentAccess,identifierPipelineVerified:false,approvedPurpose});
    return {...summary,...standard,destinationCapability:segmentAccess?"segment_read_verified":"awaiting_scope",
      identitySource:"internal_hmac",format:"Klaviyo profil-id fra autoriseret matchpipeline"};
  }
  const adapter=previewAudienceDestination({destination:destination==="google"?"google_ads":"meta",
    memberCount:calculated.count,activatableCount:calculated.coverage==="missing"?null:calculated.activatable,
    campaignType,identitySource:"internal_hmac"});
  const reasons=[...adapter.blockers,...(!approvedPurpose?[purposeReason]:[])];
  return {...summary,destination,status:reasons.length?"blocked":adapter.state,reasons,warnings:adapter.warnings,
    format:adapter.format,identitySource:adapter.identitySource,
    destinationCapability:destination==="google"?googleAdsExclusionCapability(campaignType).status:"awaiting_scope"};
}

export async function downloadAudienceExport(row:RecordData,snapshotId:string) {
  const snapshot=await get("audience_snapshot",z.uuid().parse(snapshotId));
  if(!snapshot||snapshot.archivedAt||snapshot.data.audienceId!==row.id) {
    throw new AppError("not_found","Den valgte målgruppeeksport findes ikke.",404);
  }
  const keys=z.array(z.string().max(128)).max(500_000).safeParse(snapshot.data.memberKeys);
  if(!keys.success||new Set(keys.data).size!==Number(snapshot.data.count)) {
    throw new AppError("data_not_ready","Målgruppeeksportens medlemsliste kunne ikke afstemmes.",409);
  }
  return {body:internalAudienceCsv(keys.data),mime:"text/csv; charset=utf-8",name:`maalgruppe-${snapshot.id.slice(0,8)}.csv`};
}
export async function makeDecision(item:RecordData,input:Fields,mode:string,key?:string) {
  const payload=z.object({version:z.number().int().positive(),selection:z.string().trim().min(1).max(1000),rationale:z.string().trim().min(1).max(6000),expected:z.string().max(2000).optional(),followUpDays:z.array(z.number().int().min(1).max(365)).max(10).default([14,30]),scope:z.record(z.string(),z.unknown()).optional()}).parse(input);
  const asOf=appAsOf(mode);
  const scope=scopeFor(payload.scope??{},asOf);
  const evidence=(await scopeFacts(scope,mode)).metrics;
  const formulas=await captureFormulaVersions(evidence);
  const {db}=await connection();
  return db.transaction(tx=>withIdempotency(tx,`decision:${item.id}`,key,payload,async()=>{
    const current=await getInTransaction(tx,"action",item.id);
    if(!current||current.archivedAt) throw new AppError("not_found","Handlingen findes ikke.",404);
    const followUps=payload.followUpDays.length?followUpDates(asOf,payload.followUpDays):[];
    const decision=await createInTransaction(tx,"decision",{title:recordName(current),...payload,actionId:item.id,scope,evidence,formulas,followUpDates:followUps,decidedAt:asOf});
    for(const part of followUps) {
      await createInTransaction(tx,"action",{title:`Følg op · ${recordName(current)}`,status:"planned",state:"planned",dueDate:part.date,origin:"decision",
        decisionId:decision.id,objectId:item.id,objectRoute:"/actions",description:`Sammenlign beslutningsgrundlaget med samme scope ${part.daysAfterDecision} dage efter beslutningen.`,evidence:{decisionId:decision.id}});
    }
    const record=await patchInTransaction(tx,"action",item.id,payload.version,{status:"decided",state:"decided",decisionId:decision.id,decision:payload.selection,followUpDates:followUps});
    return {decision,action:record};
  }));
}
export async function compareFollowUp(item:RecordData,raw:Fields,mode:string) {
  const id=z.uuid().parse(item.data.decisionId??raw.decisionId);
  const decision=await get("decision",id);
  if(!decision) throw new AppError("not_found","Beslutningen findes ikke.",404);
  const old=checkedObject(decision.data.scope);
  const updated=await scopeFacts({...old,...raw},mode);
  return {decision,scope:updated.scope,current:updated.metrics,kind:"descriptive",limitation:"Før og efter viser observeret ændring. Designet understøtter en beskrivende konklusion."};
}

export async function queryAssistant(input:Fields,mode:string,key?:string) {
  const question=z.string().trim().min(3).max(3000).parse(input.question);
  const rawScope=checkedObject(input.scope??input);
  const requestedScope=scopeSchema.parse(Object.fromEntries(Object.entries(rawScope).filter(([,value])=>value!==""&&value!=null)));
  scopeFor(requestedScope,appAsOf(mode));
  const settings=(await list("setting",{filters:{kind:"ai"},limit:1}))[0]?.data??{};
  const provider=settings.provider??(process.env.AI_PROVIDER||"none");
  const model=typeof settings.model==="string"?settings.model.trim():process.env.AI_MODEL?.trim();
  const hasProviderKey=provider==="openai"?process.env.OPENAI_API_KEY:provider==="anthropic"?process.env.ANTHROPIC_API_KEY:undefined;
  if(mode==="production"&&model&&hasProviderKey&&!key) {
    throw new AppError("idempotency_required","Angiv en genforsøgsnøgle, før den konfigurerede AI-udbyder bruges.",400);
  }
  return runAssistantRequest(key,{question,scope:requestedScope},async()=>{
    const facts=await scopeFacts(requestedScope,mode);
    const scopeQuery=new URLSearchParams(Object.entries(facts.scope).filter(([,value])=>typeof value==="string") as [string,string][]).toString();
    const localEvidence:Evidence[]=[];
    for(const [field,label,route] of [["spend","Kontantforbrug","budget"],["orders","Billetordrer","overview"],["revenue","Nettoomsætning","overview"],["observedTransactions","Webtransaktioner","overview"]] as const) {
      const metric=facts.metrics[field];
      const value=metric.value??metric.observedSubtotal;
      localEvidence.push({id:`metric-${field}`,label,source:"Canonical målinger",href:`/${route}?${scopeQuery}`,
        summary:value==null?`Værdien er ukendt i det valgte udsnit. Dækning: ${metric.status}.`:`${metric.status==="partial"?"Observeret delsum":"Observeret værdi"} ${value} ${metric.unit}. Dækning: ${metric.status}.`,numbers:value?[value]:[]});
    }
    const [actions,decisions,checks]=await Promise.all([
      list("action",{limit:8}),list("decision",{limit:8}),list("seo_check",{filters:{status:"planned"},limit:8}),
    ]);
    for(const entry of actions.filter(x=>x.data.origin==="rule"&&!isRetiredAction(x.data))) localEvidence.push({id:entry.id,label:"Påmindelse",summary:String(entry.data.description??entry.data.title??"En handling afventer opfølgning.").slice(0,300),href:`/actions?id=${entry.id}`,source:"Handlinger"});
    for(const entry of decisions) localEvidence.push({id:entry.id,label:"Beslutningshistorik",summary:"Der er gemt en beslutning med et tilknyttet evidensudsæt og opfølgningspunkter.",href:`/actions?id=${entry.data.actionId}`,source:"Action Center"});
    for(const entry of checks) localEvidence.push({id:entry.id,label:recordName(entry),summary:"Siden er planlagt til tjek. Åbn kalenderen for at se datoen.",href:`/seo?id=${entry.id}&kind=check`,source:"SEO-kalender"});
    const answer=clean(await askAssistant(question,localEvidence,settings,mode));
    if(settings.storeConversations!==true) return {...answer,evidenceSnapshotId:null,answerId:null};
    const snapshot=await create("evidence",{name:"Svar med evidens",label:"AI-evidens",scope:facts.scope,asOf:facts.asOf,provider:answer.provider,model:answer.model,items:answer.evidence,snapshotIds:facts.coverage.map(x=>x.id),answer});
    return {...answer,evidenceSnapshotId:snapshot.id,answerId:snapshot.id};
  });
}

export async function systemOverview(email?:string) {
  if(workspaceConfigError) throw new AppError("setup_required",workspaceConfigError,503);
  const mode=readMode();
  const profile=desktopProfile();
  const {db}=await connection();
  const [migration,resources,connections,backups,jobs,observed]=await Promise.all([
    db.execute<{filename:string}>(sql`select filename from public.growth_schema_migration order by filename desc limit 1`),
    list("system",{filters:{kind:"worker"},limit:1}),list("connection"),list("system",{filters:{kind:"backup"},limit:1}),recentJobs(),
    profile==="workspace" ? listObservedExtracts() : {items:[]},
  ]);
  const heartbeat=resources[0]?.data.heartbeatAt;
  const workerJob=await workerJobStatus({timeZone:workspaceConfig.timeZone});
  const datedExtracts=observed.items.filter(item=>item.coveredTo);
  const latestByAccount=Map.groupBy(datedExtracts,item=>JSON.stringify([item.source,item.accountId]));
  const latest=[...latestByAccount.values()].map(entries=>({
    source:entries[0].source, to:entries.map(entry=>entry.coveredTo!).sort().at(-1)!,
  }));
  const businessDates=latest.filter(({source})=>source!=="search_console");
  const hasLiveMeasurements=connections.some(row=>row.data.workspaceLive===true&&row.data.provider!=="klaviyo"&&row.data.source==="provider"&&row.data.lastSuccess);
  const recordedThrough=hasLiveMeasurements?undefined:(businessDates.length?businessDates:latest).map(({to})=>to).sort()[0];
  const viewer=displayName(email);
  return {mode,dataMode:mode,appVersion:manifest.version,desktopProfile:profile,
    owner:{name:viewer,initials:initials(viewer)},organization:workspaceConfig.organizationName,
    googleAdsAccounts:workspaceCampaignAccounts,
    workspaceLive:profile==="workspace"&&workspaceLiveEnabled(mode),
    demoInstance:mode==="demo"||profile==="workspace"?process.env.APP_DEMO_INSTANCE:undefined,
    asOf:appAsOf(mode),recordedThrough,authenticationConfigured:authenticationConfigured(),web:"working",
    worker:workerJob?"cloud_run_job":typeof heartbeat==="string"&&Date.now()-Date.parse(heartbeat)<120_000?"working":"offline",
    workerJob,
    workerHeartbeat:heartbeat??null,migration:migration.rows[0]?.filename??null,lastBackup:backups[0]?.data??null,connections,jobs,
    limits:{bigQueryBytes:process.env.BIGQUERY_MAX_BYTES_PER_QUERY||null,bigQueryDailyBytes:process.env.BIGQUERY_DAILY_BYTES_LIMIT||null,aiDailyTokens:process.env.AI_DAILY_LIMIT||24000,aiMonthlyTokens:process.env.AI_MONTHLY_TOKEN_LIMIT||240000,modelJobs:process.env.MAX_CONCURRENT_MODEL_JOBS||1,apiRequestsPerMinute:process.env.EXTERNAL_API_REQUESTS_PER_MINUTE||30}};
}
export function publicIssueId(input:string) { return digest(input).slice(0,16);}
