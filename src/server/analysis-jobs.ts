import { create, get, patch } from "../db/store";
import { AppError, checkedObject } from "./contracts";
import type { Fields } from "./contracts";
import { runAnalysis } from "./analysis-process";
import { recheckModelTrainingSources } from "./model-freshness";
import { prepareModelInput } from "./research";

export async function runExperimentJob(kind:"experiment_design"|"experiment_analyse",data:Fields,mode:string,signal?:AbortSignal) {
  const op=kind==="experiment_design"?"experiment-design":"experiment-analyse";
  const result=await runAnalysis(op,data.input as Fields,mode,signal);
  const item=await get("experiment",String(data.recordId));
  if(item&&!item.archivedAt&&item.version===data.version) {
    const delta=kind==="experiment_design"?{design:result}:{result,conclusion:result.conclusion,
      status:result.status==="awaiting_maturation"?"awaiting_maturation":"completed"};
    await patch("experiment",item.id,item.version,delta,{actor:"worker"}).catch(error=>{
      if(error?.code!=="version_conflict") throw error;
    });
  }
  return result;
}

export async function runModelJob(kind:"model_audit"|"model_fit",input:Fields,id:string,mode:string,signal?:AbortSignal) {
  if(kind==="model_audit") {
    const prepared=await prepareModelInput(input,mode);
    delete prepared.trainingSources;
    return runAnalysis("model-audit",prepared,mode,signal);
  }
  let row=await get("model",id);
  if(!row) {
    const prepared=await prepareModelInput(input,mode);
    const {trainingSources,...jobInput}=prepared;
    row=await create("model",{name:typeof input.name==="string"?input.name:"Meridian · Modelkørsel",status:"fitting",input:jobInput,
      ...(trainingSources?{trainingSources}:{})},{id,key:id,actor:"worker"});
  }
  const jobInput=checkedObject(row.data.input);
  try {
    const result=await runAnalysis("model-fit",{...jobInput,artifactId:id},mode,signal);
    const current=await get("model",id);
    const status=result.status??"review_required";
    if(current && !current.archivedAt) await patch("model",id,current.version,{status,result,modelArtifact:result.modelArtifact??null,inputChecksum:result.inputChecksum??null},{actor:"worker"});
    const refreshed=await recheckModelTrainingSources(id);
    return {...result,status:refreshed.modelIds.includes(id)?"stale":status,modelId:id};
  } catch(error) {
    const current=await get("model",id);
    if(current&&!current.archivedAt) await patch("model",id,current.version,{status:signal?.aborted?"archived":"diagnostics_failed",result:{code:error instanceof AppError?error.code:"analysis_failed"}},{actor:"worker"});
    throw error;
  }
}

export async function runScenarioJob(kind:"scenario_simulate"|"scenario_optimise",payload:Fields,mode:string,signal?:AbortSignal) {
  const result=await runAnalysis(kind==="scenario_simulate"?"scenario-simulate":"scenario-optimise",payload.input as Fields,mode,signal);
  if(typeof payload.recordId==="string") {
    const row=await get("scenario",payload.recordId);
    if(row&&row.version===payload.version) await patch("scenario",row.id,row.version,{result,resultType:result.type,computedAt:new Date().toISOString()},{actor:"worker"}).catch(error=>{if(error?.code!=="version_conflict") throw error;});
  }
  return result;
}
