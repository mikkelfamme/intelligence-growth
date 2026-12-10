import { Temporal } from "@js-temporal/polyfill";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { backupDatabase } from "../db/backup";
import { connection, closeDatabase } from "../db/client";
import { readMode } from "../db/config";
import type { DataMode } from "../db/config";
import { create, get, list, patch, pruneExpiredImports } from "../db/store";
import { isRetiredJob } from "../domain/workspace-visibility";
import { AppError, localDay } from "./contracts";
import type { Fields } from "./contracts";
import { generateExport } from "./exports";
import { importPreview } from "./imports";
import { deliverDueJourneys } from "./journey-service";
import { recomputeActions } from "./marketing";
import { markModelsStaleFromSourceRun } from "./model-freshness";
import { claimJob, enqueue, finishJob, generalQueue, heartbeatJob, jobBoss, modelQueue, recoverJobs, stopBoss } from "./queue";
import type { JobKind } from "./queue";
import { discoverWorkspaceBigQueryCoverage, runPageCheck, runSourceSync, runSourceVerification } from "./sources-service";
import type { PageCheckStep } from "./sources-service";
import { runSeoCalendarAnalysis } from "./seo-checks";
import { openUpload } from "./upload-security";
import { workspaceLiveEnabled, workspaceRuntimeConfig } from "./workspace-live";
import { readWorkspaceHistory, runWorkspaceHistoryStep, scheduleWorkspaceHistory } from "./workspace-history";

const processMode=readMode();
const inFlight=new Set<AbortController>();
const stopSignal=new AbortController();
const ignored=()=>undefined;
const outcomeLog=(event:string,jobId?:string,code?:string)=>console.info(JSON.stringify({event,...(jobId?{job_id:jobId}:{}),...(code?{code}:{})}));
async function objectFor(kind:string,payload:Fields) {
  const item=await get(kind,z.uuid().parse(payload.recordId));
  if(!item||item.archivedAt) throw new AppError("not_found","Jobbets registrering findes ikke.",404);
  return item;
}
async function systemMarker(kind:string,data:Fields) {
  const current=(await list("system",{filters:{kind},limit:1}))[0];
  if(current) return patch("system",current.id,current.version,data,{actor:"worker"}).catch(ignored);
  return create("system",{name:kind,kind,...data},{key:`system-${kind}`,actor:"worker"}).catch(ignored);
}
async function afterSourceSync(result: Awaited<ReturnType<typeof runSourceSync>>) {
  const runId="runId" in result&&typeof result.runId==="string"?result.runId:null;
  const staleModels=runId?await markModelsStaleFromSourceRun(runId):{modelIds:[]};
  if("snapshotId" in result&&result.snapshotId) await enqueue("rules",{},`after-sync-${staleModels.modelIds.length?runId:result.snapshotId}`).catch(ignored);
  return {...result,staleModels:staleModels.modelIds};
}
async function perform(kind:JobKind,payload:Fields,id:string,mode:DataMode,signal:AbortSignal) {
  if(isRetiredJob(kind)) throw new AppError("not_found","Denne funktion er fjernet fra arbejdsrummet.",404);
  if(kind==="rules") return recomputeActions(mode);
  if(kind==="connection_verify") return runSourceVerification(await objectFor("connection",payload),mode,signal);
  if(kind==="sync") {
    const record=await objectFor("connection",payload);
    return afterSourceSync(await runSourceSync(record,payload.range as {from:string;to:string},mode,signal));
  }
  if(kind==="bigquery_history"&&workspaceLiveEnabled(mode)) {
    return runWorkspaceHistoryStep(payload, {
      discover: (row, stop) => discoverWorkspaceBigQueryCoverage(row, mode, stop),
      sync: async (row, range, tables, stop) => {
        await afterSourceSync(await runSourceSync(row, range, mode, stop, { tables, historyStep: true }));
      },
    },signal);
  }
  if(kind==="page_check") {
    if(payload.step==="calendar_review") return runSeoCalendarAnalysis(await objectFor("seo_check",payload),mode,signal,id);
    return runPageCheck(await objectFor("seo_plan",payload),mode,payload.step as PageCheckStep,signal);
  }
  if(kind==="export") return generateExport(id);
  if(kind==="import_preview") return importPreview(openUpload(String(payload.bytes)),String(payload.filename),payload.options,{key:id});
  if(kind==="backup") {
    const output=await backupDatabase();
    const data={completedAt:new Date().toISOString(),name:output.fileName,size:output.bytes,files:output.fileCount};
    await systemMarker("backup",data);
    return data;
  }
  if(kind==="journey_delivery") return deliverDueJourneys(mode);
  if(kind==="maintenance") {
    const imports=await pruneExpiredImports();
    const {pool}=await connection();
    await pool.query("update growth_job set payload='{}'::jsonb,result=null where kind='import_preview' and created_at<now()-interval '24 hours' and state in ('succeeded','failed','cancelled')");
    return {imports};
  }
  if(kind==="restore_probe"&&mode==="test") {
    await delay(Math.max(0,Math.min(60000,Number(payload.milliseconds)||1000)),undefined,{signal});
    return {echo:payload.marker??null};
  }
  throw new AppError("unsupported_job","Jobtypen understøttes ikke.");
}
function problemFor(error:unknown) {
  if(error instanceof Error&&"code" in error&&typeof error.code==="string"&&["AppError","DomainError","SourceError","KlaviyoError"].includes(error.name)) {
    const value=error as Error & {code:string;retryable?:boolean;retryAfterMs?:number};
    return {code:value.code,message:value.message,retryable:value.retryable,retryAfterMs:value.retryAfterMs};
  }
  if(error instanceof z.ZodError) return {code:"validation_error",message:"Jobbets input matcher ikke valideringskontrakten."};
  return {code:"job_failed",message:"Jobbet kunne ikke gennemføres. Åbn køen for at se forsøget."};
}
async function processDelivery(value:{id:string;data:{id:string}}) {
  const item=await claimJob(value.data.id,value.id);
  if(!item) return;
  const controller=new AbortController();
  inFlight.add(controller);
  const heartbeat=setInterval(()=>{
    void heartbeatJob(item.id,value.id).then(owned=>{if(!owned) controller.abort();}).catch(()=>controller.abort());
  },4500);
  outcomeLog("job_started",item.id);
  try {
    const result=await perform(item.kind as JobKind,item.payload,item.id,processMode,controller.signal);
    if(!controller.signal.aborted) await finishJob(item,result);
    outcomeLog("job_finished",item.id);
  } catch(error) {
    if(controller.signal.aborted||stopSignal.signal.aborted) return;
    const problem=problemFor(error);
    await finishJob(item,null,problem);
    outcomeLog("job_problem",item.id,problem.code);
  } finally {
    clearInterval(heartbeat);
    inFlight.delete(controller);
  }
}
function asWhole(raw:unknown,fallback:number,min:number,max:number) {
  const result=Number(raw??fallback);
  return Number.isInteger(result)&&result>=min&&result<=max?result:fallback;
}
let lastMinute="";
let lastHeartbeat=0;
async function timers() {
  await recoverJobs();
  const workspace=workspaceLiveEnabled(processMode);
  if(workspace) await scheduleWorkspaceHistory();
  if(Date.now()-lastHeartbeat>30_000) {
    await systemMarker("worker",{heartbeatAt:new Date().toISOString(),state:"working"});
    lastHeartbeat=Date.now();
  }
  const now=Temporal.Now.zonedDateTimeISO("Europe/Copenhagen");
  const today=now.toPlainDate().toString();
  const minuteKey=now.toInstant().toString().slice(0,16);
  if(lastMinute===minuteKey) return;
  lastMinute=minuteKey;
  if(processMode==="test") return;
  const policy=(await list("setting",{filters:{kind:"operations_policy"},limit:1}))[0]?.data??{};
  const dayMinute=now.hour*60+now.minute;
  const schedule=workspace?540:asWhole(policy.syncMinute,540,0,1439);
  const backupTime=asWhole(policy.backupMinute,135,0,1439);
  if(dayMinute>=backupTime) {
    if(process.env.BACKUP_ENCRYPTION_KEY && process.env.BACKUP_DESTINATION) await enqueue("backup",{},today);
    await enqueue("maintenance",{},today);
  }
  if(processMode!=="production"&&!workspace) return;
  if(processMode==="production"&&process.env.LIVE_EXTERNAL_ACTIONS==="true") await enqueue("journey_delivery",{},minuteKey);
  const sources=await list("connection");
  for(const row of sources) {
    const provider=String(row.data.provider);
    if(workspace&&provider==="bigquery"&&["queued","running"].includes(readWorkspaceHistory(row)?.status??"")) continue;
    if(workspace&&(row.data.workspaceLive!==true||provider==="klaviyo"||typeof row.data.lastSuccess!=="string"||
      ["missing_permission","not_configured"].includes(String(row.data.status))||localDay(row.data.lastSuccess).toString()===today)) continue;
    const raw=(row.data.config??{}) as Fields;
    const config=workspace?workspaceRuntimeConfig(provider,{activated:raw.activated===true,paused:raw.paused===true}):raw;
    if(config.activated!==true || config.paused===true) continue;
    const isEvents=provider==="klaviyo";
    if(isEvents?now.minute%asWhole(policy.eventIntervalMinutes,15,5,60)!==0:dayMinute<schedule) continue;
    const weekSweep=!isEvents&&now.dayOfWeek===7;
    const lookback=asWhole(config.lookbackDays,isEvents?2:weekSweep?14:3,1,60);
    const end=now.toPlainDate().subtract({days:isEvents?0:1}).toString();
    const from=Temporal.PlainDate.from(end).subtract({days:lookback-1}).toString();
    await enqueue("sync",{recordId:row.id,range:{from,to:end,...(isEvents?{incremental:true}:{})}},`scheduled:${row.id}:${isEvents?minuteKey:today}:${weekSweep?"wide":"daily"}`).catch(error=>outcomeLog("schedule_problem",undefined,problemFor(error).code));
  }
}
async function boot() {
  await connection();
  const boss=await jobBoss();
  const modelConcurrency=asWhole(process.env.MAX_CONCURRENT_MODEL_JOBS,1,1,4);
  await boss.work<{id:string}>(generalQueue,{pollingIntervalSeconds:1,localConcurrency:2},async jobs=>{for(const job of jobs) await processDelivery(job);});
  await boss.work<{id:string}>(modelQueue,{pollingIntervalSeconds:1,localConcurrency:modelConcurrency,groupConcurrency:modelConcurrency},async jobs=>{for(const job of jobs) await processDelivery(job);});
  outcomeLog("worker_ready");
  while(!stopSignal.signal.aborted) {
    await timers().catch(error=>outcomeLog("scheduler_problem",undefined,problemFor(error).code));
    await delay(5000,undefined,{signal:stopSignal.signal}).catch(ignored);
  }
}
for(const name of ["SIGINT","SIGTERM"] as const) process.on(name,()=>{
  stopSignal.abort();
  for(const controller of inFlight) controller.abort();
});
boot().catch(error=>{outcomeLog("worker_start_failed",undefined,problemFor(error).code);process.exitCode=1;}).finally(async()=>{
  await stopBoss().catch(ignored);
  await closeDatabase().catch(ignored);
});
