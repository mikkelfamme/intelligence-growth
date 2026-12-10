import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase } from "../../src/db/client";
import { publishSnapshot, readBusiness, readMedia } from "../../src/db/facts";
import { create, get, history, patch } from "../../src/db/store";
import { lockModelTrainingSources, markModelsStaleFromSourceRun, recheckModelTrainingSources } from "../../src/server/model-freshness";

afterAll(closeDatabase);
const testDatabase=process.env.APP_MODE==="test"&&Boolean(process.env.DATABASE_URL);

describe.skipIf(!testDatabase)("Modelkilders friskhed i isoleret PostgreSQL",()=>{
  it("only marks the model whose pinned input actually changed inside its training weeks",async()=>{
    const tag=randomUUID();
    const source=`fixture-media-${tag}`;
    const account="test-account";
    const inWeek="2027-01-07";
    const afterWeek="2027-01-11";
    const snapshotId="fixture-stable-model-dataset";
    const week="2027-01-04";
    // The test uses synthetic facts in APP_MODE=test and exercises the production provenance contract.
    const dataset={evidenceMode:"production",snapshotId,kpi:"orders",currency:"DKK",channels:["Paid search"],rows:[{week}]};
    const scope={product:"day_ticket",market:"DK"};
    const fixtureMedia={source,accountId:account,campaignId:"campaign-day-ticket",currency:"DKK",date:inWeek,
      product:"day_ticket",market:"DK",channel:"Paid search",funding:"cash" as const,spend:"1000",impressions:5000};
    const otherProduct={...fixtureMedia,campaignId:"unrelated",product:"membership",spend:"2000"};
    const originalRange={start:inWeek,end:inWeek};
    const original=await publishSnapshot(source,originalRange,{media:[fixtureMedia,otherProduct]},
      {observedAt:"2027-02-01T08:00:00Z"});
    const initialRaw=await readMedia({source,snapshotId:original.snapshotId});
    const trainingSources=lockModelTrainingSources(dataset,scope,initialRaw,[]);
    expect(trainingSources?.references).toEqual([
      {kind:"media",source,accountId:account,snapshotId:original.snapshotId,days:[inWeek],scopedFactIds:[initialRaw.find(row=>row.campaignId===fixtureMedia.campaignId)!.externalId]},
    ]);
    expect(lockModelTrainingSources({...dataset,evidenceMode:"synthetic"},scope,initialRaw,[])).toBeUndefined();
    const result={status:"validated",diagnostics:{rhat:1.02}};
    const metadata={name:`Model ${tag}`,status:"validated",input:{dataset},modelArtifact:randomUUID(),inputChecksum:"locked-checksum",result};
    const trained=await create("model",{...metadata,trainingSources});
    const legacy=await create("model",metadata);

    const repeat=await publishSnapshot(source,originalRange,{media:[otherProduct,fixtureMedia]},
      {observedAt:"2027-02-01T09:00:00Z"});
    expect(repeat.snapshotId).toBe(original.snapshotId);
    expect(await markModelsStaleFromSourceRun(repeat.runId)).toEqual({modelIds:[]});

    const later=await publishSnapshot(source,{start:afterWeek,end:afterWeek},{media:[{...fixtureMedia,date:afterWeek,spend:"3000"}]},
      {observedAt:"2027-02-01T10:00:00Z"});
    expect(await markModelsStaleFromSourceRun(later.runId)).toEqual({modelIds:[]});

    const unrelated=await publishSnapshot(source,originalRange,{media:[fixtureMedia,{...otherProduct,spend:"3333"},{...fixtureMedia,accountId:"other",spend:"4000"}]},
      {observedAt:"2027-02-01T11:00:00Z"});
    expect(unrelated.snapshotId).not.toBe(original.snapshotId);
    expect(await markModelsStaleFromSourceRun(unrelated.runId)).toEqual({modelIds:[]});

    const changed=await publishSnapshot(source,originalRange,{media:[{...fixtureMedia,spend:"2400"},otherProduct]},
      {observedAt:"2027-02-01T12:00:00Z"});
    const at="2027-02-01T12:30:00Z";
    expect(await markModelsStaleFromSourceRun(changed.runId,{at})).toEqual({modelIds:[trained.id]});
    expect((await get("model",trained.id))?.data).toMatchObject({
      status:"stale",result,modelArtifact:metadata.modelArtifact,inputChecksum:"locked-checksum",trainingSources,
      staleness:{at,reason:"training_source_changed",previousStatus:"validated",snapshotId:changed.snapshotId,sourceRunId:changed.runId,
        changes:[{kind:"media",source,accountId:account,beforeSnapshotId:original.snapshotId,days:[inWeek]}]},
    });
    expect((await history("model",trained.id)).map(entry=>entry.data.status)).toEqual(["stale","validated"]);
    expect((await get("model",legacy.id))?.data.status).toBe("validated");
    expect(await markModelsStaleFromSourceRun(changed.runId,{at})).toEqual({modelIds:[]});
  });

  it("separates a business order target from revenue-only changes and lost snapshot races",async()=>{
    const source=`fixture-orders-${randomUUID()}`;
    const weekday="2027-03-01";
    const row={source,accountId:"tickets",date:weekday,currency:"DKK",orders:100,revenue:"4600",scans:88,
      outcomeType:"business_actual" as const, product:"day_ticket",market:"DK"};
    const range={start:weekday,end:weekday};
    const initial=await publishSnapshot(source,range,{business:[row]},
      {observedAt:"2027-04-01T08:00:00Z"});
    const data={evidenceMode:"production",snapshotId:"another-fixture-locked-dataset",kpi:"orders",currency:"DKK",channels:["Search"],rows:[{week:weekday}]};
    const trainingSources=lockModelTrainingSources(data,{},[],await readBusiness({source,snapshotId:initial.snapshotId}));
    const model=await create("model",{name:"Order model",status:"review_required",trainingSources,input:{dataset:data}});
    const lost=await publishSnapshot(source,range,{business:[{...row,orders:1000}]},{observedAt:"2027-04-01T09:00:00Z"});
    const current=await publishSnapshot(source,range,{business:[{...row,revenue:"32000"}]},{observedAt:"2027-04-01T10:00:00Z"});
    expect(await markModelsStaleFromSourceRun(lost.runId)).toEqual({modelIds:[]});
    expect(await markModelsStaleFromSourceRun(current.runId)).toEqual({modelIds:[]});
    const changed=await publishSnapshot(source,range,{business:[{...row,orders:98}]},{observedAt:"2027-04-01T11:00:00Z"});
    expect(await markModelsStaleFromSourceRun(changed.runId,{modelId:model.id})).toEqual({modelIds:[model.id]});
    expect((await get("model",model.id))?.data.staleness).toMatchObject({changes:[{kind:"business",days:[weekday]}]});
  });

  it("rechecks after fitting and makes one transition despite concurrent source and post-fit checks",async()=>{
    const tag=randomUUID();
    const source=`fixture-active-fit-${tag}`;
    const day="2027-05-03";
    const range={start:day,end:day};
    const fact={source,accountId:"test-fit-account",date:day,currency:"DKK",channel:"Search",
      spend:"1000",impressions:5000};
    const initial=await publishSnapshot(source,range,{media:[fact]},{observedAt:"2027-06-01T08:00:00Z"});
    const dataset={evidenceMode:"production",snapshotId:`training-${tag}`,kpi:"orders",currency:"DKK",channels:["Search"],rows:[{week:day}]};
    const trainingSources=lockModelTrainingSources(dataset,{},await readMedia({source,snapshotId:initial.snapshotId}),[]);
    const fitted=await create("model",{name:"Model under træning",status:"fitting",input:{dataset},trainingSources});
    expect(await recheckModelTrainingSources(fitted.id)).toEqual({modelIds:[]});
    const revised=await publishSnapshot(source,range,{media:[{...fact,impressions:7500}]},{observedAt:"2027-06-01T08:15:00Z"});
    expect(await markModelsStaleFromSourceRun(revised.runId)).toEqual({modelIds:[]});
    await patch("model",fitted.id,fitted.version,{status:"validated",result:{diagnostics:{rhat:1.01}}});
    const outcomes=await Promise.all([
      recheckModelTrainingSources(fitted.id),
      markModelsStaleFromSourceRun(revised.runId,{modelId:fitted.id}),
    ]);
    expect(outcomes.flatMap((operation)=>operation.modelIds)).toEqual([fitted.id]);
    expect((await get("model",fitted.id))?.data).toMatchObject({status:"stale",staleness:{sourceRunId:revised.runId}});
    expect((await history("model",fitted.id)).map(item=>item.data.status)).toEqual(["stale","validated","fitting"]);
  });
});
