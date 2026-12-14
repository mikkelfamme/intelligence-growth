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
import { claimJob, enqueue, finishJob, generalQueue, heartbeatJob, jobBoss, modelQueue, recoverJobs, retryJob, stopBoss } from "./queue";
import type { FinishedState, JobKind } from "./queue";
import { holdRunnerLock } from "./job-runner";
import { asWhole, defaultChunkDays, defaultInitialSyncDays, nextOnceSync, onceExitCode, onceSyncKey, queueDrained } from "./once-plan";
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
const onceMode=process.argv.includes("--once")||process.env.WORKER_MODE==="once";
const outcomes={succeeded:0,failed:0};
const recordOutcome=(state:FinishedState)=>{if(state==="succeeded") outcomes.succeeded++; if(state==="failed") outcomes.failed++;};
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
    if(!controller.signal.aborted) recordOutcome(await finishJob(item,result));
    outcomeLog("job_finished",item.id);
  } catch(error) {
    if(controller.signal.aborted||stopSignal.signal.aborted) return;
    const problem=problemFor(error);
    recordOutcome(await finishJob(item,null,problem));
    outcomeLog("job_problem",item.id,problem.code);
  } finally {
    clearInterval(heartbeat);
    inFlight.delete(controller);
  }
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
// Once-tilstand: planlæg forfaldne job én gang, behandl køerne til de er tomme, og stop.
// Bruges som Cloud Run Job, startet af Cloud Scheduler én gang dagligt eller af webtjenesten.
async function syncJobState(key:string) {
  const {pool}=await connection();
  return (await pool.query<{id:string;state:string;error_code:string|null}>("select id,state,error_code from growth_job where key=$1",[`sync:${key}`])).rows[0];
}
async function hasOpenSync(recordId:string) {
  const {pool}=await connection();
  return Boolean((await pool.query("select 1 from growth_job where kind='sync' and payload->>'recordId'=$1 and state in ('queued','running','retry_wait') limit 1",[recordId])).rowCount);
}
/** Planlægger forfaldne job. `first` er kørslens første planlægning: kun her prøves en fejlet periode igen. Returnerer antal nye job. */
async function planOnce(first:boolean) {
  const workspace=workspaceLiveEnabled(processMode);
  if(first&&workspace) await scheduleWorkspaceHistory();
  if(processMode==="test") return 0;
  const now=Temporal.Now.zonedDateTimeISO("Europe/Copenhagen");
  const today=now.toPlainDate().toString();
  let added=0;
  if(first) {
    if(process.env.BACKUP_ENCRYPTION_KEY && process.env.BACKUP_DESTINATION) await enqueue("backup",{},today);
    await enqueue("maintenance",{},today);
  }
  if(processMode!=="production"&&!workspace) return added;
  if(first&&processMode==="production"&&process.env.LIVE_EXTERNAL_ACTIONS==="true") await enqueue("journey_delivery",{},`once:${today}`);
  const initialDays=asWhole(process.env.WORKER_INITIAL_SYNC_DAYS,defaultInitialSyncDays,1,1825);
  const chunkDays=asWhole(process.env.WORKER_SYNC_CHUNK_DAYS,defaultChunkDays,1,366);
  for(const row of await list("connection")) {
    const provider=String(row.data.provider);
    if(workspace&&provider==="bigquery"&&["queued","running"].includes(readWorkspaceHistory(row)?.status??"")) continue;
    if(workspace&&(row.data.workspaceLive!==true||provider==="klaviyo"||typeof row.data.lastSuccess!=="string"||
      ["missing_permission","not_configured"].includes(String(row.data.status))||localDay(row.data.lastSuccess).toString()===today)) continue;
    const raw=(row.data.config??{}) as Fields;
    const config=workspace?workspaceRuntimeConfig(provider,{activated:raw.activated===true,paused:raw.paused===true}):raw;
    if(config.activated!==true || config.paused===true) continue;
    try {
      if(await hasOpenSync(row.id)) continue;
      const range=nextOnceSync({today,weekday:now.dayOfWeek,events:provider==="klaviyo",lookbackDays:config.lookbackDays,initialDays,chunkDays,
        synced:{syncedFrom:row.data.syncedFrom,syncedTo:row.data.syncedTo,refreshedOn:row.data.refreshedOn}});
      if(!range) continue;
      const key=onceSyncKey(row.id,range);
      const prior=await syncJobState(key);
      if(prior) {
        // Samme periode er allerede kørt: en gennemført hentes ikke igen. En fejlet prøves igen ved kørslens start.
        if(first&&["failed","cancelled"].includes(prior.state)&&prior.error_code!=="external_result_unknown") {await retryJob(prior.id);added++;}
        continue;
      }
      await enqueue("sync",{recordId:row.id,range},key);
      added++;
    } catch(error) {
      outcomeLog("schedule_problem",undefined,problemFor(error).code);
    }
  }
  return added;
}
async function queueState() {
  const {pool}=await connection();
  const result=await pool.query<{running:number;due:number;later:number}>(`select
    count(*) filter (where state='running')::int as running,
    count(*) filter (where state in ('queued','retry_wait') and due_at<=now()+interval '2 minutes')::int as due,
    count(*) filter (where state in ('queued','retry_wait') and due_at>now()+interval '2 minutes')::int as later
    from growth_job`);
  return result.rows[0] ?? {running:0,due:0,later:0};
}
async function drain(deadline:number) {
  const stop=await startWork();
  let lastRecovery=Date.now();
  let lastHeartbeat=0;
  try {
    for(;;) {
      if(stopSignal.signal.aborted||Date.now()>=deadline) return false;
      if(Date.now()-lastRecovery>30_000) {await recoverJobs();lastRecovery=Date.now();}
      if(Date.now()-lastHeartbeat>30_000) {await systemMarker("worker",{heartbeatAt:new Date().toISOString(),state:"once"});lastHeartbeat=Date.now();}
      if(queueDrained(await queueState(),inFlight.size)) return true;
      await delay(1000,undefined,{signal:stopSignal.signal}).catch(ignored);
    }
  } finally {
    await stop();
  }
}
async function settleInFlight() {
  for(const controller of inFlight) controller.abort();
  const until=Date.now()+10_000;
  while(inFlight.size&&Date.now()<until) await delay(200);
}
async function runOnce() {
  const maxSeconds=asWhole(process.env.WORKER_MAX_SECONDS,3300,60,86_400);
  const deadline=Date.now()+maxSeconds*1000;
  await connection();
  let timedOut=false;
  let lock=await holdRunnerLock();
  if(!lock) {outcomeLog("worker_once_busy");return 0;}
  await systemMarker("worker",{heartbeatAt:new Date().toISOString(),startedAt:new Date().toISOString(),finishedAt:null,state:"once"});
  outcomeLog("worker_once_started");
  try {
    await recoverJobs();
    await planOnce(true);
    for(;;) {
      const drained=await drain(deadline);
      if(!drained) {timedOut=true;await settleInFlight();break;}
      // Næste bid af historikken for de kilder, der blev færdige med den forrige.
      if(await planOnce(false)) continue;
      // Frigiv låsen, og se efter igen: et job sat i kø imens, mens webtjenesten så låsen optaget, behandles nu.
      await lock.release();
      lock=null;
      if(queueDrained(await queueState(),0)) break;
      lock=await holdRunnerLock();
      if(!lock) break;
    }
  } finally {
    if(lock) await lock.release().catch(ignored);
  }
  const left=await queueState();
  const outcome={failed:outcomes.failed,timedOut};
  await systemMarker("worker",{heartbeatAt:new Date().toISOString(),finishedAt:new Date().toISOString(),state:"idle",
    lastRun:{succeeded:outcomes.succeeded,failed:outcomes.failed,timedOut,waiting:left.due+left.later}});
  console.info(JSON.stringify({event:"worker_once_finished",succeeded:outcomes.succeeded,failed:outcomes.failed,timed_out:timedOut,waiting:left.due+left.later}));
  return onceExitCode(outcome);
}
async function startWork() {
  const boss=await jobBoss();
  const modelConcurrency=asWhole(process.env.MAX_CONCURRENT_MODEL_JOBS,1,1,4);
  await boss.work<{id:string}>(generalQueue,{pollingIntervalSeconds:1,localConcurrency:2},async jobs=>{for(const job of jobs) await processDelivery(job);});
  await boss.work<{id:string}>(modelQueue,{pollingIntervalSeconds:1,localConcurrency:modelConcurrency,groupConcurrency:modelConcurrency},async jobs=>{for(const job of jobs) await processDelivery(job);});
  return async()=>{await boss.offWork(generalQueue).catch(ignored);await boss.offWork(modelQueue).catch(ignored);};
}
async function boot() {
  await connection();
  await startWork();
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
(onceMode?runOnce().then(code=>{process.exitCode=code;}):boot()).catch(error=>{outcomeLog(onceMode?"worker_once_failed":"worker_start_failed",undefined,problemFor(error).code);process.exitCode=1;}).finally(async()=>{
  await stopBoss().catch(ignored);
  await closeDatabase().catch(ignored);
});
