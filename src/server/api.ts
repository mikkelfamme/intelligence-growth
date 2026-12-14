import { randomUUID } from "node:crypto";
import { z } from "zod";
import { readMode } from "../db/config";
import { duplicate, get, history, list } from "../db/store";
import type { RecordData } from "../db/store";
import { desktopProfile, owner } from "./auth";
import { AppError, appAsOf, assertStorable, checkedObject, fieldsSchema, ibKey, localDay, recordSchemas, scopeSchema, scopeFor } from "./contracts";
import type { Fields } from "./contracts";
import { calculatePage, forecastFor, funnelOverview, metricBreakdown, overview, scopeFacts } from "./marketing";
import { todayBrief } from "./today";
import { campaignFunnel, campaignPortfolio, changeCampaignIdea, refreshCampaignReviews } from "./campaigns";
import { keywordPlanner, keywordResearch, keywordSearchConsole } from "./keywords";
import { refreshSeoReminders } from "./seo-checks";
import { seoSuggestions, updateSeoSuggestion } from "./seo-suggestions";
import { purchaseJourneys } from "./purchase-journeys";
import { channelEconomy } from "./channel-economy";
import { calculateFormula } from "../domain/formula";
import type { FormulaFields } from "../domain/formula";
import { canonicalFormulaFields } from "./formula-snapshots";
import { audienceRuleSchema } from "../domain/audiences";
import { isRetiredAction } from "../domain/workspace-visibility";
import { previewPublicationMove } from "../domain/seo";
import { journeyOperation } from "./journey-service";
import type { JourneyOperation } from "./journey-service";
import { parseAllowedUrl } from "../integrations/seo";
import { initialConnectionOptions, runGoogleChangeOperation } from "./sources-service";
import { cancelJob, enqueue, jobDetails, recentJobs, retryJob } from "./queue";
import type { JobKind } from "./queue";
import { commitImport, importPreview, importTemplate } from "./imports";
import { importObservedExtracts, listObservedExtracts, observedImportBytes, observedImportSchema } from "./observed-import";
import { downloadReport, generateReport } from "./reporting";
import { downloadExport } from "./exports";
import { protectUpload } from "./upload-security";
import { digest } from "./files";
import { audienceCohorts, audienceExport, audiencesOverlap, compareFollowUp, downloadAudienceExport, latestAudienceEvaluation, makeDecision, queryAssistant, runAudience, searchObjects, systemOverview } from "./workspace-service";
import { archivePersonalRecord, commitCustomFieldMigration, createPersonalRecord, patchPersonalRecord, previewCustomFieldMigration, restorePersonalRecord } from "./personalisation";
import { configureWorkspaceConnection, workspaceConnectionList, workspaceLiveEnabled, workspaceProviderSchema, workspaceSyncRange } from "./workspace-live";
import { pauseWorkspaceHistory, resumeWorkspaceHistory, startWorkspaceHistory } from "./workspace-history";
import { triggerJobRunner } from "./job-runner";

const routes:Record<string,string>={actions:"action",budgets:"budget",audiences:"audience",funnel:"campaign",campaigns:"campaign","seo/plans":"seo_plan","seo/pages":"seo_plan","seo/checks":"seo_check","keywords/saved":"keyword",journeys:"journey",reports:"report",connections:"connection",settings:"setting",notes:"daily_note","daily-notes":"daily_note",context:"context",decisions:"decision",evidence:"evidence"};
const readOnlyKinds=new Set(["report","evidence","decision"]);
const journeyOps=new Set(["validate","simulate","compile","deploy-draft","activate","pause","reconcile","prepare-approval","create-template"]);
const versionSchema=z.number().int().positive();
const maxBody=16*1024*1024;

const reshape=(input:unknown)=>JSON.parse(JSON.stringify(input)) as Fields;
function linkHeaders() {
  return {"Cache-Control":"no-store","X-Robots-Tag":"noindex, nofollow, noarchive"};
}
function download(file:{body:string|Uint8Array;mime:string;name:string}) {
  const attachment=file.name.replace(/[^a-zA-Z0-9_.-]/g,"_");
  return new Response(typeof file.body==="string"?file.body:Buffer.from(file.body),{headers:{...linkHeaders(),"Content-Type":file.mime,"Content-Disposition":`attachment; filename="${attachment}"`,"X-Content-Type-Options":"nosniff"}});
}
function completed(data:unknown,status=200,warnings:unknown[]=[]) {return {data,status,warnings};}
type RouteResult=ReturnType<typeof completed>|Response;
async function longJob(kind:JobKind,payload:Fields,key?:string) {
  const data=await enqueue(kind,reshape(payload),key);
  // Med APP_RUNNER=cloud-run-job starter webtjenesten en kørsel af Cloud Run-jobbet. Ellers gør den lokale worker arbejdet.
  const runner=await triggerJobRunner();
  return completed({...data,runner:runner.status},202,runner.message?[{code:`runner_${runner.status}`,message:runner.message}]:[]);
}
async function required(kind:string,id:string,options:{includeArchived?:boolean}={}):Promise<RecordData> {
  const record=await get(kind,id);
  if(!record||(!options.includeArchived&&record.archivedAt)) throw new AppError("not_found","Registreringen findes ikke.",404);
  return record;
}
async function boundedBody(request:Request,max:number) {
  const declared=Number(request.headers.get("content-length")??0);
  if(declared>max) throw new AppError("payload_too_large","Forespørgslen overskrider filgrænsen.",413);
  if(!request.body) return Buffer.alloc(0);
  const reader=request.body.getReader();
  const chunks:Uint8Array[]=[];
  let size=0;
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done) break;
      size+=value.length;
      if(size>max) {
        void reader.cancel().catch(()=>undefined);
        throw new AppError("payload_too_large","Forespørgslen overskrider filgrænsen.",413);
      }
      chunks.push(value);
    }
  } finally {reader.releaseLock();}
  return Buffer.concat(chunks,size);
}
async function jsonBody(request:Request,max=maxBody):Promise<Fields> {
  const content=await boundedBody(request,max);
  if(!content.length) return {};
  if(!request.headers.get("content-type")?.toLowerCase().includes("application/json")) throw new AppError("validation_error","Vælg JSON som forespørgselsformat.",415);
  let decoded:unknown;
  try {decoded=JSON.parse(content.toString("utf8"));} catch {throw new AppError("validation_error","Indholdet er ikke gyldig JSON.");}
  const data=fieldsSchema.parse(decoded);
  assertStorable(data);
  return data;
}
async function uploadPreview(request:Request,key?:string):Promise<RouteResult> {
  const contentType=request.headers.get("content-type")??"";
  let file:Uint8Array;
  let filename:string;
  let options:Fields;
  if(contentType.toLowerCase().startsWith("multipart/form-data")) {
    const raw=await boundedBody(request,9*1024*1024);
    const data=await new Response(raw,{headers:{"Content-Type":contentType}}).formData().catch(()=>{throw new AppError("validation_error","Uploaden kunne ikke læses.");});
    const uploaded=data.get("file");
    if(typeof uploaded==="string"||uploaded===null) throw new AppError("validation_error","Vælg en fil til forhåndsvisning.");
    file=new Uint8Array(await uploaded.arrayBuffer());
    filename=uploaded.name;
    try{options=reshape({kind:data.get("kind")??data.get("type"),source:data.get("source")||undefined,defaultCurrency:data.get("defaultCurrency")||undefined,mapping:typeof data.get("mapping")==="string"&&data.get("mapping")?JSON.parse(String(data.get("mapping"))):undefined});}
    catch {throw new AppError("validation_error","Kolonnekoblingen skal være gyldig JSON.");}
  } else {
    const data=await jsonBody(request);
    file=new TextEncoder().encode(z.string().min(1).max(8*1024*1024).parse(data.text));
    filename=z.string().max(180).parse(data.filename??"import.csv");
    options=reshape({kind:data.kind,source:data.source,defaultCurrency:data.defaultCurrency,mapping:data.mapping});
  }
  if(file.length>8*1024*1024) throw new AppError("payload_too_large","Uploaden må højst fylde 8 MB.",413);
  if(file.length>250_000) return longJob("import_preview",{bytes:protectUpload(file),digest:digest(file),filename,options},key);
  return completed(await importPreview(file,filename,options,{key}),201);
}
const expectedStatuses=new Set([400,401,403,404,405,409,410,413,415,422,429,500,502,503,504]);

function rowScope(row:RecordData,kind:string,opts:Fields) {
  if(kind==="budget"&&opts.from&&opts.to && (String(row.data.to)<String(opts.from)||String(row.data.from)>String(opts.to))) return false;
  return ["product","market","channel"].every(k=>!opts[k]||row.data[k]===opts[k]||row.data[k]==null);
}
function validateDomain(kind:string,data:Fields) {
  const parsed=recordSchemas[kind]?checkedObject(recordSchemas[kind].parse(data)):data;
  if(kind==="audience") audienceRuleSchema.parse(parsed.rule);
  if(kind==="seo_plan"||kind==="seo_check") parseAllowedUrl(String(parsed.url));
  return parsed;
}
function withGeneratedPath(id:string) {return z.uuid().parse(id);}
async function generalRecord(prefix:string,path:string[],method:string,params:Fields,body:Fields,mode:string,key?:string):Promise<RouteResult> {
  const kind=routes[prefix];
  const [id,op]=path;
  if(!id) {
    if(method==="GET") {
      const archived=params.archived==="true";
      const seoReminders = kind==="action"&&!archived
        ? (await Promise.all([refreshCampaignReviews(mode),refreshSeoReminders(mode)]))[1] : null;
      const limit=z.coerce.number().int().min(1).max(5000).parse(params.limit??500);
      const offset=z.coerce.number().int().nonnegative().parse(params.offset??0);
      const sort=typeof params.sort==="string"?{field:params.sort,direction:params.direction==="asc"?"asc" as const:"desc" as const}:undefined;
      const items=await list(kind,{archived,limit,offset,search:typeof params.q==="string"?params.q:undefined,sort,...(kind==="setting"&&typeof params.kind==="string"?{filters:{kind:params.kind}}:{})});
      const filtered=items.filter(row=>rowScope(row,kind,params) && (kind!=="action"||(!isRetiredAction(row.data)
        && (row.data.rule!=="seo_check_due"||seoReminders===null||seoReminders.has(row.id)))));
      return completed({items:filtered,total:filtered.length,offset,limit});
    }
    if(method==="POST"&&!readOnlyKinds.has(kind)) {
      const data=validateDomain(kind,checkedObject(body.data??body));
      if(kind==="seo_check"&&data.status==="done") data.completedDate=localDay(appAsOf(mode)).toString();
      return completed(await createPersonalRecord(kind,data,{key}),201);
    }
    throw new AppError("method_not_allowed","Operationen findes ikke for denne samling.",405);
  }
  const safeId=withGeneratedPath(id);
  if(!op&&method==="GET") {
    const row=await required(kind,safeId,{includeArchived:true});
    if(kind==="action"&&isRetiredAction(row.data)) throw new AppError("not_found","Handlingen vises ikke længere i arbejdsrummet.",404);
    return completed(row);
  }
  if(!op&&method==="PATCH"&&!readOnlyKinds.has(kind)) {
    const {version,...fields}=body;
    const current=await required(kind,safeId);
    const delta={...checkedObject(fields.data??fields)};
    if(kind==="seo_plan"&&delta.policies===undefined&&current.data.policies) delete delta.policies;
    if(kind==="seo_check"&&delta.status!==undefined&&delta.status!==current.data.status) {
      delta.completedDate=delta.status==="done"?localDay(appAsOf(mode)).toString():null;
    }
    validateDomain(kind,{...current.data,...delta});
    return completed(await patchPersonalRecord(kind,safeId,versionSchema.parse(version),delta,{key}));
  }
  if(op==="history"&&method==="GET") return completed({items:await history(kind,safeId)});
  if(op==="archive"&&method==="POST"&&kind!=="evidence") {
    const current=await required(kind,safeId,{includeArchived:true});
    return completed(await archivePersonalRecord(kind,current.id,versionSchema.parse(body.version),{key}));
  }
  if(op==="restore"&&method==="POST"&&kind!=="evidence") return completed(await restorePersonalRecord(kind,safeId,versionSchema.parse(body.version),versionSchema.optional().parse(body.restoreVersion??body.targetVersion),{key}));
  if(op==="duplicate"&&method==="POST"&&!readOnlyKinds.has(kind)) return completed(await duplicate(kind,safeId,key),201);
  const row=await required(kind,safeId);
  if(kind==="budget"&&op==="forecast"&&method==="POST") return completed(await forecastFor(row,mode,body));
  if(kind==="budget"&&op==="forecast"&&method==="GET") return completed(await forecastFor(row,mode,params));
  if(kind==="audience"&&op==="evaluate"&&method==="POST") return completed(await runAudience(row,body,mode,key));
  if(kind==="audience"&&op==="evaluation"&&method==="GET") return completed(await latestAudienceEvaluation(row));
  if(kind==="audience"&&op==="export-preview"&&method==="POST") return completed(await audienceExport(row,body,mode,key));
  if(kind==="campaign"&&op==="classification") {
    if(method==="GET") return completed({...row,...row.data,campaignId:row.data.externalId??row.id});
    if(method==="PATCH") {
      const {version,...fields}=body;
      const values=checkedObject(fields.data??fields);
      const payload={...row.data,...values};
      validateDomain(kind,payload);
      return completed(await patchPersonalRecord(kind,safeId,versionSchema.parse(version),values,{key}));
    }
  }
  if(kind==="action"&&["decision","decide"].includes(op??"")&&method==="POST") return completed(await makeDecision(row,body,mode,key),201);
  if(kind==="action"&&op==="follow-up"&&(method==="GET"||method==="POST")) return completed(await compareFollowUp(row,{...params,...body},mode));
  if(kind==="seo_plan"&&op==="calculate"&&method==="POST") {
    const only=Object.fromEntries(["campaignStart","channels","plannedDate","publishedDate","verified","chosenLeadDays","policies"].filter(k=>body[k]!==undefined).map(k=>[k,body[k]]));
    const asOf=appAsOf(mode);
    if(body.preview===true) return completed(previewPublicationMove({...row.data,asOf} as Parameters<typeof previewPublicationMove>[0],only));
    return completed(calculatePage(row,asOf,only));
  }
  if(kind==="seo_plan"&&op==="check"&&method==="POST"){
    const step=z.enum(["http","inspect","pagespeed","rendered"]).parse(body.step??(body.inspection===true?"inspect":"http"));
    return longJob("page_check",{recordId:safeId,step},key);
  }
  if(kind==="seo_check"&&op==="analyse"&&method==="POST") return longJob("page_check",{recordId:safeId,step:"calendar_review"},key);
  if(kind==="journey"&&op&&journeyOps.has(op)&&method==="POST") return completed(await journeyOperation(op as JourneyOperation,row,body,mode));
  if(kind==="connection"&&op==="verify"&&method==="POST") return longJob("connection_verify",{recordId:safeId},key);
  if(kind==="setting"&&["migration-preview","migration-commit"].includes(op??"")&&method==="POST") return completed(await (op==="migration-preview"?previewCustomFieldMigration(row,body):commitCustomFieldMigration(row,body,key)));
  if(kind==="report"&&op==="download"&&method==="GET") return download(await downloadReport(safeId,String(params.format??"pdf")));
  throw new AppError("not_found","Operationen findes ikke.",404);
}

async function dispatch(path:string[],method:string,params:Fields,body:Fields,mode:string,actor:string,key?:string,email?:string):Promise<RouteResult> {
  const joined=path.join("/");
  if(joined==="connections/workspace") {
    if(!workspaceLiveEnabled(mode)||desktopProfile()!=="workspace") throw new AppError("not_found","Liveforbindelserne findes i Windows-arbejdsrummet.",404);
    if(method==="GET") return completed(await workspaceConnectionList());
    if(method==="POST") {
      const { provider, action, range }=z.object({provider:workspaceProviderSchema,action:z.enum(["sync","pause","history","resume"]),range:scopeSchema.optional()}).parse(body);
      const asOf=appAsOf(mode);
      if(provider==="bigquery") {
        const today=localDay(asOf).toString();
        const fallback=workspaceSyncRange(asOf);
        const period={from:range?.from??fallback.from,to:action==="history"?today:range?.to??fallback.to};
        if(action==="sync"&&(period.from>period.to||period.to>today)) {
          throw new AppError("validation_error","Vælg en gyldig start- og slutdato, senest i dag.",422);
        }
        const row=await configureWorkspaceConnection(provider,action==="pause");
        if(action==="pause") {
          await pauseWorkspaceHistory(row.id);
          return completed({status:"paused"});
        }
        const history=action==="resume"?await resumeWorkspaceHistory(row.id)
          :await startWorkspaceHistory(row.id,action==="history"?"all":"selected",period);
        return completed({status:"queued",history});
      }
      if(action!=="sync"&&action!=="pause") throw new AppError("validation_error","Historikhentning findes under BigQuery.",422);
      const period=range ? scopeFor(range,asOf) : workspaceSyncRange(asOf);
      const lastDay=localDay(asOf).subtract({days:1}).toString();
      if(action==="sync" && (period.to>lastDay || Date.parse(period.to)-Date.parse(period.from)>89*86_400_000)) {
        throw new AppError("validation_error","Vælg højst 90 afsluttede dage, senest i går.",422);
      }
      const row=await configureWorkspaceConnection(provider,action==="pause");
      if(action==="pause") return completed({status:"paused"});
      if(provider==="klaviyo") return longJob("connection_verify",{recordId:row.id},key);
      return longJob("sync",{recordId:row.id,range:{from:period.from,to:period.to}},key);
    }
    throw new AppError("method_not_allowed","Metoden findes ikke for liveforbindelser.",405);
  }
  if(method==="GET") {
    if(joined==="overview") return completed(await overview(params,mode));
    if(joined==="today") return completed(await todayBrief(mode));
    if(joined==="campaigns/portfolio") return completed(await campaignPortfolio(params,mode));
    if(joined==="campaigns/funnel") return completed(await campaignFunnel(params,mode));
    if(joined==="purchase-journeys") return completed(await purchaseJourneys(params,mode));
    if(joined==="economy/channels") return completed(await channelEconomy(params,mode));
    if(joined==="metrics") return completed(await metricBreakdown(params,mode));
    if(joined==="funnel/summary") return completed(await funnelOverview(params,mode));
    if(joined==="keywords/research") return completed(await keywordResearch(params,mode));
    if(joined==="seo/suggestions") return completed(await seoSuggestions(mode));
    if(joined==="search") return completed(await searchObjects(params.q));
    if(joined==="system"||joined==="status") return completed(await systemOverview(email));
    if(joined==="openapi") return completed(openApi());
    if(joined==="jobs") return completed({items:await recentJobs(50)});
    if(joined==="audiences/cohorts") return completed(await audienceCohorts(params,mode));
    if(path[0]==="audiences"&&path[2]==="exports"&&path[4]==="download"&&path.length===5) {
      const row=await required("audience",withGeneratedPath(path[1]));
      return download(await downloadAudienceExport(row,withGeneratedPath(path[3])));
    }
    if(joined==="connections/options") return completed(initialConnectionOptions(readMode()));
    if(path[0]==="connections"&&path[2]==="changes"&&path.length===3) {
      const row=await required("connection",withGeneratedPath(path[1]));
      return completed({items:await list("external_change",{filters:{provider:"google_ads",connectionId:row.id,ownerId:actor},limit:30})});
    }
    if(joined==="imports/template") {
      const template=importTemplate(params.kind??params.type);
      return download({body:template.text,name:template.name,mime:"text/csv; charset=utf-8"});
    }
    if(joined==="imports/observed") return completed(await listObservedExtracts());
    if(path[0]==="exports"&&path[2]==="download") return download(await downloadExport(path[1]));
    if(path[0]==="jobs"&&path.length===2) return completed(await jobDetails(withGeneratedPath(path[1])));
    if(joined==="assistant") {const items=(await list("evidence",{limit:100})).filter(row=>row.data.answer);return completed({items,total:items.length});}
    if(path[0]==="assistant"&&path.length===2) return completed(await required("evidence",withGeneratedPath(path[1])));
  }
  if(method==="POST") {
    if(joined==="rules/recompute") return longJob("rules",{},key);
    if(joined==="campaigns/ideas") return completed(await changeCampaignIdea(body,mode,key));
    if(joined==="keywords/planner") return completed(await keywordPlanner(body,mode));
    if(joined==="keywords/search-console") return completed(await keywordSearchConsole(body,mode));
    if(joined==="seo/suggestions") return completed(await updateSeoSuggestion(body,mode,key));
    if(joined==="exports") return longJob("export",{},key);
    if(joined==="backups") return longJob("backup",{},key);
    if(joined==="audiences/overlap") return completed(await audiencesOverlap(body,mode));
    if(joined==="audiences/cohorts") return completed(await audienceCohorts(body,mode));
    if(joined==="formulas/evaluate"||joined==="settings/formula") {
      const text=z.string().min(1).max(2000).parse(body.expression);
      if(body.fields) return completed({...calculateFormula(text,checkedObject(body.fields) as FormulaFields),source:"manual_inputs"});
      const result=await scopeFacts(body.scope??body,mode);
      const fields=canonicalFormulaFields(result.metrics);
      return completed({...calculateFormula(text,fields),source:"canonical",scope:result.scope,snapshotIds:result.coverage.map(x=>x.id)});
    }
    if(joined==="assistant/query") return completed(await queryAssistant(body,mode,key));
    if(joined==="reports/generate") {
      if(body.template==="journey") throw new AppError("report_template_retired","Åbn en eksisterende gæsterejserapport under Gemte rapporter.",410);
      return completed(await generateReport(body,mode,key),201);
    }
    if(joined==="sync-runs") {
      const row=await required("connection",z.uuid().parse(body.connectionId??body.connection_id??body.sourceId??body.id));
      const range=scopeFor(body.range??body,appAsOf(mode));
      return longJob("sync",{recordId:row.id,range:{from:range.from,to:range.to}},key);
    }
    if(path[0]==="imports"&&path[2]==="commit") return completed(await commitImport(withGeneratedPath(path[1]),body));
    if(path[0]==="jobs"&&path[2]==="cancel") return completed(await cancelJob(withGeneratedPath(path[1])));
    if(path[0]==="jobs"&&path[2]==="retry") return completed(await retryJob(withGeneratedPath(path[1])));
    if(path[0]==="connections"&&path[2]==="changes") {
      const operation=z.enum(["preview","validate","activate","reconcile"]).parse(path[3]);
      const row=await required("connection",withGeneratedPath(path[1]));
      return completed(await runGoogleChangeOperation(operation,row,{...body,...(key?{key}: {})},readMode(),actor));
    }
    if(path[0]==="connections"&&path[2]==="sync") {
      const row=await required("connection",withGeneratedPath(path[1]));
      const range=scopeFor(body.range??body,appAsOf(mode));
      return longJob("sync",{recordId:row.id,range:{from:range.from,to:range.to}},key);
    }
  }
  const two=path.slice(0,2).join("/");
  if(routes[two]) return generalRecord(two,path.slice(2),method,params,body,mode,key);
  if(routes[path[0]]) return generalRecord(path[0],path.slice(1),method,params,body,mode,key);
  throw new AppError("not_found","Siden eller operationen findes ikke.",404);
}
function openApi() {
  const jsonSchema=(value:z.ZodType)=>z.toJSONSchema(value,{io:"input",unrepresentable:"any"});
  const variant=(response:number)=>({description:response===202?"Job sat i kø":response===201?"Gemt registrering":"Autoriseret resultat"});
  const getOperation={responses:{"200":variant(200)}};
  const postOperation=(schema:z.ZodType=fieldsSchema,code=200)=>({requestBody:{required:true,content:{"application/json":{schema:jsonSchema(schema)}}},responses:{[code]:variant(code)}});
  const paths:Fields={};
  for(const [url,kind] of Object.entries(routes)) {
    paths["/"+url]={get:getOperation,...(!readOnlyKinds.has(kind)?{post:postOperation(recordSchemas[kind],201)}:{})};
    paths[`/${url}/{id}`]={parameters:[{in:"path",name:"id",required:true,schema:jsonSchema(z.uuid())}],get:getOperation,...(!readOnlyKinds.has(kind)?{patch:postOperation(fieldsSchema)}:{})};
  }
  const pathsGet=["overview","today","metrics","search","funnel/summary","campaigns/portfolio","campaigns/funnel","economy/channels","purchase-journeys","system","keywords/research","seo/suggestions","budgets/{id}/forecast","audiences/cohorts","audiences/{id}/evaluation","connections/options","evidence/{id}","reports/{id}/download","exports/{id}/download","jobs/{id}"];
  for(const url of pathsGet) paths["/"+url]={get:{...getOperation,parameters:["from","to","product","market","channel"].map(name=>({in:"query",name,schema:jsonSchema(scopeSchema.shape[name as keyof typeof scopeSchema.shape])}))}};
  const jobs=["rules/recompute","seo/pages/{id}/check","seo/checks/{id}/analyse","connections/{id}/verify","sync-runs","exports","jobs/{id}/cancel"];
  const posts=["budgets/{id}/forecast","campaigns/ideas","keywords/planner","keywords/search-console","audiences/{id}/evaluate","audiences/overlap","audiences/{id}/export-preview","seo/plans/{id}/calculate","seo/suggestions","assistant/query","imports/preview","imports/{id}/commit","reports/generate",...Array.from(journeyOps,x=>`journeys/{id}/${x}`)];
  for(const url of jobs) paths["/"+url]={post:postOperation(fieldsSchema,202)};
  for(const url of posts) paths["/"+url]={...checkedObject(paths["/"+url]??{}),post:postOperation(fieldsSchema)};
  paths["/imports/observed"]={get:getOperation,post:postOperation(observedImportSchema,201)};
  return {openapi:"3.1.0",info:{title:"Intelligence & Growth",version:"1.0.0"},servers:[{url:"/api/v1"}],paths,components:{schemas:{Scope:jsonSchema(scopeSchema),Record:jsonSchema(fieldsSchema)}}};
}

function serverTiming(started:number,result:unknown) {
  const total=performance.now()-started;
  const steps=result&&typeof result==="object"&&"timing" in result&&result.timing&&typeof result.timing==="object"?Object.entries(result.timing as Record<string,number>):[];
  return [...steps.map(([name,ms])=>`${name};dur=${Number(ms).toFixed(0)}`),`app;dur=${total.toFixed(1)}`].join(", ");
}
export async function apiRequest(request:Request,path:string[]) {
  const requestId=randomUUID();
  const started=performance.now();
  try {
    const auth=await owner(request);
    const method=request.method;
    const keyHeader=request.headers.get("Idempotency-Key");
    const key=keyHeader?ibKey.parse(keyHeader):undefined;
    const params=Object.fromEntries(new URL(request.url).searchParams.entries());
    const joined=path.join("/");
    let outcome:RouteResult;
    if(method==="POST"&&joined==="imports/observed") outcome=completed(await importObservedExtracts(await jsonBody(request,observedImportBytes)),201);
    else if(method==="POST"&&joined==="imports/preview") outcome=await uploadPreview(request,key);
    else outcome=await dispatch(path,method,params,["POST","PATCH"].includes(method)?await jsonBody(request):{},auth.mode,auth.id,key,auth.email);
    if(outcome instanceof Response) return outcome;
    const result=outcome.data;
    const meta={schema_version:"1.0",data_mode:auth.mode,as_of:appAsOf(auth.mode),coverage_status:result&&typeof result==="object"&&"coverage" in result?result.coverage:"unknown",snapshot_id:result&&typeof result==="object"&&"snapshotId" in result?result.snapshotId:null};
    const timing=serverTiming(started,result);
    const elapsed=performance.now()-started;
    if(elapsed>800) console.info(JSON.stringify({event:"slow_request",request_id:requestId,path:joined,ms:Math.round(elapsed)}));
    return Response.json({request_id:requestId,data:result,warnings:outcome.warnings,meta},{status:outcome.status,headers:{...linkHeaders(),"Server-Timing":timing}});
  } catch(error) {
    const typed=error instanceof Error&&["AppError","DomainError","SourceError","KlaviyoError"].includes(error.name);
    const failure=typed?error as AppError & {fieldErrors?:unknown;retryAfterMs?:number}:null;
    const validation=error instanceof z.ZodError;
    const status=validation?422:failure&&expectedStatuses.has(failure.status)?failure.status:failure?422:500;
    const code=validation?"validation_error":failure&&typeof failure.code==="string"?failure.code:"internal_error";
    if(status>=500) console.error(JSON.stringify({request_id:requestId,code}));
    const message=validation?"Kontrollér de markerede felter.":failure?failure.message:"Forespørgslen kunne ikke gennemføres.";
    const issues=validation?Object.fromEntries(error.issues.map(i=>[i.path.join(".")||"input",[i.message]])):failure?.details??failure?.fieldErrors;
    return Response.json({request_id:requestId,error:{code,message,retryable:failure?.retryable??status>=500,...(issues?{field_errors:issues}:{})}},
      {status,headers:{...linkHeaders(),...(failure?.retryAfterMs?{"Retry-After":String(Math.ceil(failure.retryAfterMs/1000))}:{})}});
  }
}
