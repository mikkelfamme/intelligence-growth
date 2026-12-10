import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { connection } from "../db/client";
import { readMode } from "../db/config";
import { businessFacts, currentPartitions, mediaFacts, records, snapshots, sourceRuns } from "../db/schema";
import { fingerprint } from "../db/hash";
import { get, getInTransaction, patchInTransaction, type Transaction } from "../db/store";
import { dateAdd } from "../domain/metrics";
import type { Fields } from "./contracts";

const id=z.uuid();
const day=z.iso.date();
const text=z.string().min(1);
const reference=z.object({
  kind:z.enum(["media","business"]),source:text,accountId:text,snapshotId:id,
  days:z.array(day).min(1), scopedFactIds:z.array(text).optional(),
});
const lockedSources=z.object({
  version:z.literal(1),datasetSnapshotId:text,kpi:z.enum(["orders","revenue"]),channels:z.array(text).min(1),
  currency:z.string().regex(/^[A-Z]{3}$/),product:text.optional(),market:text.optional(),channel:text.optional(),
  references:z.array(reference).min(1),
});
type LockedSources=z.infer<typeof lockedSources>;
type Reference=z.infer<typeof reference>;
type FactIdentity={
  source:string;accountId:string;date:string;snapshotId?:string|null;externalId?:string|null;
  product?:string|null;market?:string|null;currency?:string|null;
};
type MediaSource=FactIdentity & {channel?:string|null;funding?:string|null};
type BusinessSource=FactIdentity & {outcomeType?:string};
const format=z.object({
  evidenceMode:z.literal("production"),snapshotId:text,kpi:z.enum(["orders","net_revenue"]),
  currency:z.string().regex(/^[A-Z]{3}$/),channels:z.array(text).min(1),rows:z.array(z.object({week:day})).min(1),
});

function matchingDimensions(row:Pick<FactIdentity,"product"|"market">, scope:Pick<LockedSources,"product"|"market">) {
  return (!scope.product||scope.product===row.product) && (!scope.market||scope.market===row.market);
}
const partitionKey=(kind:string,source:string,account:string,date:string)=>JSON.stringify([kind,source,account,date]);

/** Use only with the fact reads that produced an app-assembled production dataset. */
export function lockModelTrainingSources(
  dataset:unknown,scope:Fields,media:MediaSource[],business:BusinessSource[],
): LockedSources | undefined {
  const parsed=format.safeParse(dataset);
  if(!parsed.success) return undefined;
  const {snapshotId,currency,channels,kpi,rows}=parsed.data;
  const trainingDays=new Set(rows.flatMap(({week})=>Array.from({length:7},(_,offset)=>dateAdd(week,offset))));
  const dimensions=z.object({product:text.optional(),market:text.optional(),channel:text.optional()}).parse(scope);
  const chartChannels=channels.filter(channel=>!dimensions.channel||channel===dimensions.channel);
  if(!chartChannels.length) return undefined;
  const buckets=new Map<string,{reference:Reference;days:Set<string>;ids:Set<string>}>();
  function add(kind:Reference["kind"],fact:FactIdentity) {
    if(!fact.snapshotId||!id.safeParse(fact.snapshotId).success||!trainingDays.has(fact.date)) return;
    if(!matchingDimensions(fact,dimensions)) return;
    const key=partitionKey(kind,fact.source,fact.accountId,fact.snapshotId);
    const current=buckets.get(key)??{
      reference:{kind,source:fact.source,accountId:fact.accountId,snapshotId:fact.snapshotId,days:[]},
      days:new Set<string>(),ids:new Set<string>(),
    };
    current.days.add(fact.date);
    // The prepared media may include an explicit campaign classification override.
    // Retain its canonical fact identity so the old and revised raw rows use the same cut.
    if((dimensions.product||dimensions.market)&&fact.externalId) current.ids.add(fact.externalId);
    buckets.set(key,current);
  }
  for(const row of media) if(row.currency===currency && row.funding!=="grant_credit" && row.funding!=="grant"
    && row.channel && chartChannels.includes(row.channel)) add("media",row);
  for(const row of business) if(row.outcomeType==="business_actual" && (kpi==="orders"||row.currency===currency)) add("business",row);
  const references=[...buckets.values()].map(({reference,days,ids})=>({
    ...reference,days:[...days].sort(),...(ids.size?{scopedFactIds:[...ids].sort()}:{}),
  }));
  if(!references.length) return undefined;
  return lockedSources.parse({version:1,datasetSnapshotId:snapshotId,kpi:kpi==="orders"?"orders":"revenue",currency,
    channels:chartChannels,...dimensions,references});
}

async function readComparableFacts(
  tx:Transaction,reference:Reference,dateList:string[],newSnapshotId:string,training:LockedSources,
) {
  const lockedIds=new Set(reference.scopedFactIds??[]);
  const relevant=(row:{sourceId:string;product:string|null;market:string|null})=>lockedIds.has(row.sourceId)||matchingDimensions(row,training);
  const snapshotIds=[reference.snapshotId,newSnapshotId];
  const selectMedia=async()=>{
    const table=mediaFacts;
    const rows=await tx.select({
      snapshotId:table.snapshotId, date:table.date, sourceId:table.sourceId, product:table.product, market:table.market,
      channel:table.channel, grain:table.grain, campaignId:table.campaignId, device:table.device, network:table.network,
      spend:table.spend, impressions:table.impressions, timezone:table.timezone,
      quality:table.quality, coverage:table.coverage,
    }).from(table).where(and(eq(table.source,reference.source),eq(table.account,reference.accountId),
      eq(table.dataMode,readMode()),eq(table.currency,training.currency),eq(table.costType,"cash"),
      inArray(table.channel,training.channels),inArray(table.date,dateList),inArray(table.snapshotId,snapshotIds)));
    return rows.filter(relevant);
  };
  const selectBusiness=async()=>{
    const table=businessFacts;
    const rows=await tx.select({
      snapshotId:table.snapshotId, date:table.date, sourceId:table.sourceId, product:table.product, market:table.market, grain:table.grain,
      value:training.kpi==="orders"?table.orders:table.revenue,
      ...(training.kpi==="revenue"?{taxBasis:table.taxBasis}:{}),
      timezone:table.timezone, quality:table.quality, coverage:table.coverage,
    }).from(table).where(and(eq(table.source,reference.source),eq(table.account,reference.accountId),eq(table.dataMode,readMode()),
      eq(table.resultType,"business_actual"),training.kpi==="revenue"?eq(table.currency,training.currency):undefined,
      inArray(table.date,dateList),inArray(table.snapshotId,snapshotIds)));
    return rows.filter(relevant);
  };
  const rows=reference.kind==="media"?await selectMedia():await selectBusiness();
  const before=new Map<string,string[]>();
  const after=new Map<string,string[]>();
  for(const row of rows) {
    const {snapshotId,...evidence}=row;
    const group=snapshotId===reference.snapshotId?before:after;
    const values=group.get(row.date)??[];
    values.push(fingerprint(evidence));
    group.set(row.date,values);
  }
  return dateList.filter(date=>fingerprint((before.get(date)??[]).sort())!==fingerprint((after.get(date)??[]).sort()));
}

function savedTrainingSources(model:Fields) {
  const input=z.object({dataset:z.object({snapshotId:text,evidenceMode:z.literal("production")})}).safeParse(model.input);
  const saved=lockedSources.safeParse(model.trainingSources);
  return input.success&&saved.success&&input.data.dataset.snapshotId===saved.data.datasetSnapshotId?saved.data:null;
}

export async function markModelsStaleFromSourceRun(
  sourceRunId:string, options:{at?:string;modelId?:string}={},
) {
  if(!["production","test"].includes(readMode())) return {modelIds:[]};
  const runId=id.parse(sourceRunId);
  const changedAt=z.iso.datetime({offset:true}).parse(options.at??new Date().toISOString());
  const {db}=await connection();
  return db.transaction(async tx=>{
    const [sourceRun]=await tx.select({snapshotId:sourceRuns.snapshotId,status:sourceRuns.status}).from(sourceRuns)
      .innerJoin(snapshots,and(eq(snapshots.id,sourceRuns.snapshotId),eq(snapshots.dataMode,readMode())))
      .where(eq(sourceRuns.id,runId)).limit(1);
    if(!sourceRun?.snapshotId||!["published","unchanged"].includes(sourceRun.status)) return {modelIds:[]};
    const currentSnapshot=sourceRun.snapshotId;
    const partitions=await tx.select().from(currentPartitions).where(and(
      eq(currentPartitions.snapshotId,currentSnapshot),inArray(currentPartitions.kind,["media","business"]),
    ));
    if(!partitions.length) return {modelIds:[]};
    const activeDays=new Set(partitions.map(p=>partitionKey(p.kind,p.source,p.account,p.date)));
    const modelRows=await tx.select({id:records.id}).from(records).where(and(
      eq(records.kind,"model"),eq(records.dataMode,readMode()),isNull(records.archivedAt),
      sql`${records.data}->>'status' in ('validated','review_required')`,
      sql`${records.data}->'trainingSources' is not null`,
      options.modelId?eq(records.id,id.parse(options.modelId)):undefined,
    )).orderBy(asc(records.id));
    const modelIds:string[]=[];
    for(const candidate of modelRows) {
      const row=await getInTransaction(tx,"model",candidate.id,{lock:true});
      if(!row||row.archivedAt||!["validated","review_required"].includes(String(row.data.status))) continue;
      const saved=savedTrainingSources(row.data);
      if(!saved) continue;
      const changes=[];
      for(const reference of saved.references) {
        if(reference.snapshotId===currentSnapshot) continue;
        const dates=reference.days.filter(date=>activeDays.has(partitionKey(reference.kind,reference.source,reference.accountId,date)));
        if(!dates.length) continue;
        const changed=await readComparableFacts(tx,reference,dates,currentSnapshot,saved);
        if(changed.length) changes.push({
          kind:reference.kind,source:reference.source,accountId:reference.accountId,beforeSnapshotId:reference.snapshotId,days:changed,
        });
      }
      if(!changes.length) continue;
      await patchInTransaction(tx,"model",row.id,row.version,{
        status:"stale",
        changedFields:[...new Set(changes.map(change=>change.kind==="media"?"medieforbrug og eksponeringer":"forretnings-KPI"))],
        staleness:{reason:"training_source_changed",at:changedAt,sourceRunId:runId,snapshotId:currentSnapshot,
          previousStatus:row.data.status,changes},
      },{actor:"worker:model_freshness"});
      modelIds.push(row.id);
    }
    return {modelIds};
  });
}

/** Reconcile revisions committed while a model with locked training input was fitting. */
export async function recheckModelTrainingSources(modelId:string) {
  if(!["production","test"].includes(readMode())) return {modelIds:[]};
  const model=await get("model",id.parse(modelId));
  if(!model||model.archivedAt||!["validated","review_required"].includes(String(model.data.status))) return {modelIds:[]};
  const training=savedTrainingSources(model.data);
  if(!training) return {modelIds:[]};
  const expected=new Map<string,string>();
  const sourceNames=new Set<string>();
  const accounts=new Set<string>();
  const kinds=new Set<string>();
  let first:string|undefined;
  let last:string|undefined;
  for(const reference of training.references) {
    sourceNames.add(reference.source);
    accounts.add(reference.accountId);
    kinds.add(reference.kind);
    for(const date of reference.days) {
      expected.set(partitionKey(reference.kind,reference.source,reference.accountId,date),reference.snapshotId);
      if(!first||date<first) first=date;
      if(!last||date>last) last=date;
    }
  }
  if(!first||!last) return {modelIds:[]};
  const {db}=await connection();
  const current=await db.select().from(currentPartitions).where(and(
    inArray(currentPartitions.source,[...sourceNames]),
    inArray(currentPartitions.account,[...accounts]),
    inArray(currentPartitions.kind,[...kinds]),
    gte(currentPartitions.date,first),lte(currentPartitions.date,last),
  ));
  const observedRevisions=new Set(current.flatMap(partition=>{
    const original=expected.get(partitionKey(partition.kind,partition.source,partition.account,partition.date));
    return original&&original!==partition.snapshotId?[partition.snapshotId]:[];
  }));
  if(!observedRevisions.size) return {modelIds:[]};
  const runs=await db.select({id:sourceRuns.id,snapshotId:sourceRuns.snapshotId}).from(sourceRuns)
    .where(and(inArray(sourceRuns.snapshotId,[...observedRevisions]),inArray(sourceRuns.status,["published","unchanged"])))
    .orderBy(desc(sourceRuns.observedAt),desc(sourceRuns.id));
  const inspected=new Set<string>();
  for(const run of runs) {
    if(!run.snapshotId||inspected.has(run.snapshotId)) continue;
    inspected.add(run.snapshotId);
    // The marking transaction rereads the serving partitions and locks the model.
    // A new sync can change the former or complete this same transition meanwhile.
    const result=await markModelsStaleFromSourceRun(run.id,{modelId});
    if(result.modelIds.length) return result;
  }
  return {modelIds:[]};
}
