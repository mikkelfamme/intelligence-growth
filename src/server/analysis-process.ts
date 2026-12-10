import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { z } from "zod";
import { AppError } from "./contracts";
import type { Fields } from "./contracts";
import { assertArtifactInput } from "./model-input";

const analysisOperation=z.enum(["experiment-design","experiment-analyse","model-audit","model-fit","model-inspect","scenario-simulate","scenario-optimise"]);
const resultSchema=z.record(z.string(),z.json());

export async function runAnalysis(operation:z.infer<typeof analysisOperation>,input:Fields,mode:string,signal?:AbortSignal):Promise<Fields> {
  analysisOperation.parse(operation);
  assertArtifactInput(input,mode);
  const directory=await mkdtemp(join(tmpdir(),"growth-analysis-"));
  const analyticsRoot=resolve("analytics");
  const artifacts=resolve(process.env.ANALYTICS_ARTIFACT_DIR||"work/artifacts");
  const python=process.env.ANALYTICS_PYTHON||resolve(analyticsRoot,".venv/bin/python");
  const nativeEnvironment:Record<string,string|undefined>={};
  if(process.platform==="win32") {
    for(const name of ["SystemRoot","WINDIR","TEMP","TMP","USERPROFILE","APPDATA","LOCALAPPDATA","ANALYTICS_WINDOWS_DLL_DIRECTORY"]) {
      if(process.env[name]) nativeEnvironment[name]=process.env[name];
    }
  }
  const inputFile=join(directory,"input.json");
  const outputFile=join(directory,"output.json");
  const timeLimit=operation==="model-fit"?Number(process.env.MODEL_TIMEOUT_MS||1_800_000):180_000;
  try {
    await mkdir(artifacts,{recursive:true,mode:0o700});
    await writeFile(inputFile, JSON.stringify(input),{mode:0o600});
    if(signal?.aborted) throw new AppError("job_cancelled","Analysejobbet er afbrudt.",409);
    const result=await new Promise<{code:number|null;timedOut:boolean}>((accept,reject)=>{
      let timedOut=false;
      let grace:NodeJS.Timeout|undefined;
      const child=spawn(python,["-m","growth_analytics.cli",operation,"--input",inputFile,"--output",outputFile,"--artifacts",artifacts],{
        cwd:analyticsRoot,stdio:"ignore",
        env:{...nativeEnvironment,NODE_ENV:process.env.NODE_ENV??"production",APP_MODE:mode,APP_CODE_VERSION:process.env.APP_CODE_VERSION??"1.0.0",PATH:process.env.PATH,LANG:"C.UTF-8",PYTHONUTF8:"1",PYTHONNOUSERSITE:"1",PYTHONHASHSEED:"0",OPENBLAS_NUM_THREADS:"1",OMP_NUM_THREADS:"1",TF_NUM_INTRAOP_THREADS:"2",TF_NUM_INTEROP_THREADS:"1",TF_CPP_MIN_LOG_LEVEL:"2",CUDA_VISIBLE_DEVICES:"-1"},
      });
      const stop=()=>{
        child.kill("SIGTERM");
        grace??=setTimeout(()=>child.kill("SIGKILL"),2500);
      };
      const timeout=setTimeout(()=>{timedOut=true;stop();},timeLimit);
      const cleanup=()=>{clearTimeout(timeout);clearTimeout(grace);signal?.removeEventListener("abort",stop);};
      signal?.addEventListener("abort",stop,{once:true});
      child.once("error",()=>{cleanup();reject(new AppError("analytics_unavailable","Pythonmiljøet er utilgængeligt. Gennemfør den låste installation af analysepakken.",503));});
      child.once("close",code=>{cleanup();accept({code,timedOut});});
    });
    if(signal?.aborted) throw new AppError("job_cancelled","Analysejobbet er afbrudt.",409);
    if(result.timedOut) throw new AppError("analytics_timeout","Analysen nåede tidsgrænsen. Reducer input eller gennemgå modellen.",422);
    const info=await stat(outputFile).catch(()=>null);
    if(!info?.isFile() || info.size>6*1024*1024) throw new AppError("analytics_error","Analysemotoren returnerede ingen gyldig resultatfil. Kontrollér data- og modelkontrakten.",422);
    const parsed=resultSchema.parse(JSON.parse(await readFile(outputFile,"utf8")));
    if(result.code!==0) throw new AppError(typeof parsed.code==="string"?parsed.code:"analytics_error",typeof parsed.message==="string"?parsed.message:"Analysejobbet fejlede.",422,parsed.retryable===true);
    return parsed;
  } finally {await rm(directory,{force:true,recursive:true});}
}
