import { randomUUID } from "node:crypto";
import { eq, desc, notInArray } from "drizzle-orm";
import type { PoolClient } from "pg";
import { PgBoss } from "pg-boss";
import { connection } from "../db/client";
import { databaseUrl } from "../db/config";
import { jobs } from "../db/schema";
import { isRetiredJob, retiredJobKinds } from "../domain/workspace-visibility";
import { AppError, assertStorable } from "./contracts";
import type { Fields } from "./contracts";
import { canonical } from "./files";

export const generalQueue="growth-general";
export const modelQueue="growth-model";
export const jobKinds=["rules","connection_verify","sync","bigquery_history","page_check","experiment_design","experiment_analyse","model_audit","model_fit","scenario_simulate","scenario_optimise","import_preview","export","backup","journey_delivery","maintenance","restore_probe"] as const;
export type JobKind=typeof jobKinds[number];
const modelKinds=new Set<JobKind>(["model_fit","scenario_simulate","scenario_optimise"]);
export const queueOf=(kind:JobKind)=>modelKinds.has(kind)?modelQueue:generalQueue;
type JobRow=typeof jobs.$inferSelect;
let instance:Promise<PgBoss>|undefined;
const queueConfig={retryLimit:0,expireInSeconds:2100,retentionSeconds:14*86400,deleteAfterSeconds:86400};

export async function jobBoss():Promise<PgBoss> {
  instance??=(async()=>{
    await connection();
    const boss=new PgBoss({connectionString:databaseUrl(),monitorIntervalSeconds:10,maintenanceIntervalSeconds:45,max:4,openTelemetry:{enabled:false}});
    boss.on("error",()=>console.error(JSON.stringify({code:"queue_connection_error"})));
    boss.on("warning",()=>console.warn(JSON.stringify({code:"queue_warning"})));
    await boss.start();
    await boss.createQueue(generalQueue,queueConfig);
    await boss.createQueue(modelQueue,queueConfig);
    return boss;
  })().catch(error=>{instance=undefined;throw error;});
  return instance;
}
export async function stopBoss() {
  const boss=instance;
  instance=undefined;
  if(boss) await (await boss).stop({graceful:true,timeout:5000});
}
async function tx<T>(handler:(client:PoolClient)=>Promise<T>):Promise<T> {
  const {pool}=await connection();
  const client=await pool.connect();
  try {
    await client.query("begin");
    const result=await handler(client);
    await client.query("commit");
    return result;
  } catch(error) {
    await client.query("rollback");
    throw error;
  } finally {client.release();}
}
function queueDb(client:PoolClient) {
  return {executeSql:async(statement:string,values?:unknown[])=>({rows:(await client.query(statement,values)).rows})};
}
async function sendOn(boss:PgBoss,client:PoolClient,kind:JobKind,id:string,dueAt?:Date) {
  const queueId=await boss.send(queueOf(kind),{id},{db:queueDb(client),startAfter:dueAt,...(modelKinds.has(kind)?{group:{id:"model-compute"}}:{})});
  if (!queueId) throw new AppError("queue_unavailable","Jobbet kunne ikke sættes i kø.",503,true);
  return queueId;
}
export async function enqueue(kind:JobKind,payload:Fields,key?:string,dueAt?:Date) {
  if(isRetiredJob(kind)) throw new AppError("not_found","Denne funktion er fjernet fra arbejdsrummet.",404);
  assertStorable(payload);
  if(Buffer.byteLength(canonical(payload))>15*1024*1024) throw new AppError("payload_too_large","Jobbets input overskrider 15 MB.",413);
  const boss=await jobBoss();
  const requestKey=`${kind}:${key??randomUUID()}`;
  const id=await tx(async client=>{
    const inserted=await client.query<{id:string}>(`insert into growth_job (kind,key,state,payload,due_at) values($1,$2,'queued',$3,coalesce($4,now())) on conflict (key) do nothing returning id`,[kind,requestKey,JSON.stringify(payload),dueAt]);
    const row=inserted.rows[0];
    if(row) {
      const queueId=await sendOn(boss,client,kind,row.id,dueAt);
      await client.query("update growth_job set queue_id=$2 where id=$1",[row.id,queueId]);
      return row.id;
    }
    const prior=await client.query<{id:string;payload:Fields}>("select id,payload from growth_job where key=$1",[requestKey]);
    const comparable=(data:Fields)=>kind==="import_preview"?Object.fromEntries(Object.entries(data).filter(([key])=>key!=="bytes")):data;
    if(!prior.rows[0]||canonical(comparable(prior.rows[0].payload))!==canonical(comparable(payload))) throw new AppError("idempotency_conflict","Jobnøglen er allerede brugt til et andet input.",409);
    return prior.rows[0].id;
  });
  return {job_id:id,status_url:`/api/v1/jobs/${id}`};
}
export async function jobDetails(id:string) {
  const {db}=await connection();
  const [row]=await db.select().from(jobs).where(eq(jobs.id,id));
  if (!row) throw new AppError("not_found","Jobbet findes ikke.",404);
  return {
    id:row.id,kind:row.kind,status:row.state,state:row.state,attempts:row.attempts,
    progress:row.state==="succeeded"?100:row.state==="running"?50:0,
    result:row.result,error:row.errorCode?{code:row.errorCode,message:row.errorMessage}:null,
    createdAt:row.createdAt,updatedAt:row.updatedAt,dueAt:row.dueAt,
  };
}
export async function recentJobs(limit=15) {
  const {db}=await connection();
  return db.select({id:jobs.id,kind:jobs.kind,status:jobs.state,attempts:jobs.attempts,errorCode:jobs.errorCode,updatedAt:jobs.updatedAt})
    .from(jobs).where(notInArray(jobs.kind,[...retiredJobKinds])).orderBy(desc(jobs.updatedAt)).limit(limit);
}
export async function cancelJob(id:string) {
  const boss=await jobBoss();
  await tx(async client=>{
    const result=await client.query<{queue_id:string|null;kind:JobKind;state:string}>("select queue_id,kind,state from growth_job where id=$1 for update",[id]);
    const row=result.rows[0];
    if(!row) throw new AppError("not_found","Jobbet findes ikke.",404);
    if(!["queued","running","retry_wait"].includes(row.state)) return;
    await client.query("update growth_job set state='cancelled',updated_at=now(),lease_until=null where id=$1",[id]);
    if(row.queue_id) await boss.cancel(queueOf(row.kind),row.queue_id,{db:queueDb(client)});
  });
  return jobDetails(id);
}
export async function retryJob(id:string) {
  const boss=await jobBoss();
  await tx(async client=>{
    const result=await client.query<{kind:JobKind;state:string;error_code:string|null}>("select kind,state,error_code from growth_job where id=$1 for update",[id]);
    const row=result.rows[0];
    if(!row) throw new AppError("not_found","Jobbet findes ikke.",404);
    if(isRetiredJob(row.kind)) throw new AppError("not_found","Denne funktion er fjernet fra arbejdsrummet.",404);
    if(!["failed","cancelled"].includes(row.state)) throw new AppError("validation_error","Kun afsluttede fejl og afbrudte jobs kan genstartes.");
    if(row.error_code==="external_result_unknown") throw new AppError("external_result_unknown","Afstem ekstern status før et nyt forsøg.",409);
    const queueId=await sendOn(boss,client,row.kind,id);
    await client.query("update growth_job set state='queued',queue_id=$2,attempts=0,error_code=null,error_message=null,due_at=now(),updated_at=now() where id=$1",[id,queueId]);
  });
  return jobDetails(id);
}

export async function claimJob(id:string,queueId:string):Promise<JobRow|undefined> {
  const {db}=await connection();
  // A delivery that was replaced during recovery can never claim the job.
  const {pool}=await connection();
  const claim=await pool.query("update growth_job set state='running',attempts=attempts+1,heartbeat_at=now(),lease_until=now()+interval '30 seconds',updated_at=now() where id=$1 and queue_id=$2 and state in ('queued','retry_wait') and due_at<=now() returning id",[id,queueId]);
  if(!claim.rowCount) return undefined;
  return (await db.select().from(jobs).where(eq(jobs.id,id)))[0];
}
export async function heartbeatJob(id:string,queueId:string) {
  const {pool}=await connection();
  const result=await pool.query("update growth_job set heartbeat_at=now(),lease_until=now()+interval '30 seconds' where id=$1 and queue_id=$2 and state='running'",[id,queueId]);
  return result.rowCount===1;
}
export type FinishedState="succeeded"|"failed"|"retry_wait"|"lost";
export async function finishJob(row:JobRow,result:unknown,problem?:{code:string;message:string;retryable?:boolean;retryAfterMs?:number}):Promise<FinishedState> {
  const boss=await jobBoss();
  return tx(async client=>{
    const active=await client.query("select id from growth_job where id=$1 and queue_id=$2 and state='running' for update",[row.id,row.queueId]);
    if(!active.rowCount) return "lost";
    if(problem?.retryable && problem.code!=="external_result_unknown" && row.attempts<4 && (problem.retryAfterMs??0)<=86400_000) {
      const delay=Math.max(problem.retryAfterMs??0,2500*2**(row.attempts-1)+Math.floor(Math.random()*750));
      const next=new Date(Date.now()+delay);
      const queueId=await sendOn(boss,client,row.kind as JobKind,row.id,next);
      await client.query("update growth_job set state='retry_wait',queue_id=$3,lease_until=null,error_code=$4,error_message=$5,due_at=$6,updated_at=now() where id=$1 and queue_id=$2",[row.id,row.queueId,queueId,problem.code,problem.message,next]);
      return "retry_wait";
    }
    await client.query("update growth_job set state=$3,result=$4,error_code=$5,error_message=$6,lease_until=null,updated_at=now() where id=$1 and queue_id=$2",[row.id,row.queueId,problem?"failed":"succeeded",JSON.stringify(result??null),problem?.code??null,problem?.message??null]);
    return problem?"failed":"succeeded";
  });
}
export async function recoverJobs() {
  const boss=await jobBoss();
  return tx(async client=>{
    const abandoned=await client.query<{id:string;kind:JobKind;attempts:number;queue_id:string|null}>("select id,kind,attempts,queue_id from growth_job where (state='running' and lease_until<now()) or (state in ('queued','retry_wait') and due_at<now()-interval '1 minute' and not exists (select 1 from pgboss.job where pgboss.job.id=growth_job.queue_id and pgboss.job.state in ('created','retry','active'))) order by due_at limit 20 for update skip locked");
    for(const row of abandoned.rows) {
      if(row.attempts>=4) {
        await client.query("update growth_job set state='failed',error_code='worker_recovery_limit',error_message='Jobbet mistede sin worker flere gange.',lease_until=null,updated_at=now() where id=$1",[row.id]);
        continue;
      }
      // The attempt may have crossed an external boundary. Its operation journal reconciles before the next dispatch.
      const queueId=await sendOn(boss,client,row.kind,row.id);
      await client.query("update growth_job set state='queued',queue_id=$2,lease_until=null,due_at=now(),updated_at=now() where id=$1",[row.id,queueId]);
    }
    return abandoned.rowCount;
  });
}
