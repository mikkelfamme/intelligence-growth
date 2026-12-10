import { sql } from "drizzle-orm";
import { z } from "zod";
import { connection } from "../db/client";
import { mediaFactSchema, publishSnapshot, readMedia, readWebCampaigns, webCampaignFactSchema, webCampaignGrain } from "../db/facts";
import { createInTransaction, getInTransaction, list, patchInTransaction, withIdempotency } from "../db/store";
import { AppError, assertStorable, recordSchemas } from "./contracts";
import type { Fields } from "./contracts";
import { canonical, csvFile, digest, importDate, importDecimal, parseUpload } from "./files";
import type { ImportValue } from "./files";
import { pseudonymousBuyer, saveImportedTickets } from "./ticket-import";

const templates={
  campaign:["externalId","name","source","accountId","channel","product","market","primary"],
  budget:["externalId","name","budget","currency","from","to","accountId","channel","product","market"],
  media:["externalId","date","accountId","campaignId","channel","spend","currency","impressions","clicks","product","market","sourceTimezone","taxBasis","clickKind"],
  web_campaign:["date","accountId","utmSource","utmMedium","utmCampaign","sessions","checkoutSessions","purchaseSessions","purchases","webRevenue","currency","product","market","region","sourceTimezone"],
  seo_plan:["externalId","name","url","campaignStart","plannedDate","publishedDate","channels","product","market"],
  experiment_observation:["experimentId","unitId","date","group","value"],
  ticket:["externalId","subject","date","amount","currency","product","quantity","visitDate","status","refundId","refundAmount","scanId","scanDate","market"],
  context:["externalId","name","date","kind","note"],
} as const;
const types=z.enum(["campaign","budget","media","web_campaign","seo_plan","experiment_observation","ticket","context"]);
type ImportKind=z.infer<typeof types>;
const aliases:Record<string,ImportKind>={campaigns:"campaign",budgets:"budget",media_spend:"media",seo:"seo_plan",landing_pages:"seo_plan",experiments:"experiment_observation",orders:"ticket",tickets:"ticket"};
const names:Record<string,string>={externalId:"id",name:"navn",accountId:"konto",campaignId:"kampagne",date:"dato",channel:"kanal",spend:"forbrug",currency:"valuta",impressions:"visninger",clicks:"klik",product:"produkt",market:"marked",budget:"beløb",from:"fra",to:"til",plannedDate:"planlagtDato",campaignStart:"kampagnestart",publishedDate:"publiceretDato",value:"værdi"};
const dateKeys=new Set(["date","from","to","plannedDate","publishedDate","campaignStart","scanDate","visitDate"]);
const decimalKeys=new Set(["budget","spend","value","amount","refundAmount","webRevenue"]);
const integers=new Set(["impressions","clicks","quantity","sessions","checkoutSessions","purchaseSessions","purchases"]);
const metaSchema=z.object({kind:z.string(),source:z.string().trim().min(1).max(80).optional(),mapping:z.record(z.string(),z.string()).optional(),defaultCurrency:z.string().regex(/^[A-Z]{3}$/).optional()});

export function fileKind(request: unknown) {
  const k=z.string().min(1).parse(request);
  if ((aliases[k]??k)==="experiment_observation") throw new AppError("not_found","Denne importtype er fjernet fra arbejdsrummet.",404);
  return types.parse(aliases[k]??k);
}
export function importTemplate(request:unknown) {
  const k=fileKind(request);
  return {name:`skabelon-${k}.csv`,text:csvFile(templates[k],[])};
}
function uuidFor(key:string):string {
  const h=digest(key);
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;
}
function normalizedHeader(x:string) {return x.normalize("NFC").toLowerCase().replace(/[ _-]/g,"").trim();}
function transformValue(key:string,value:ImportValue,excel1904:boolean) {
  if(value===null||value==="") return undefined;
  if(typeof value==="string"&&value.startsWith("«Excel-formel:")) throw new Error("Excel-formler skal erstattes med faste celleværdier før import.");
  if(dateKeys.has(key)) return importDate(value,excel1904);
  if(decimalKeys.has(key)) return key==="value"?Number(importDecimal(value)):importDecimal(value);
  if(integers.has(key)){
    const num=Number(importDecimal(value));
    if(!Number.isSafeInteger(num)||num<0) throw new Error("Brug et heltal på mindst nul.");
    return num;
  }
  if(key==="channels") return String(value).split(/[\s,|]+/).filter(Boolean);
  return String(value).trim().slice(0,4000);
}
type PreviewRow={index:number;id?:string;state:"new"|"changed"|"unchanged"|"rejected";data?:Fields;before?:Fields;version?:number;errors?:Record<string,string>};
type TicketImported={externalId:string;subject:string;date:string;amount:string;currency:string;product:string;quantity:number;status:string;visitDate?:string;refundId?:string;refundAmount?:string;scanId?:string;scanDate?:string;market?:string};
const ticketInput=z.object({
  externalId:z.string().min(1),subject:z.string().regex(/^[a-zA-Z0-9_.:/-]{1,180}$/),
  date:z.iso.date(),amount:z.string(),currency:z.string().regex(/^[A-Z]{3}$/),product:z.string().min(1),quantity:z.number().int().positive(),
  status:z.enum(["paid","pending","cancelled","partial_refund","refunded"]).default("paid"),
  visitDate:z.iso.date().optional(),refundId:z.string().min(1).optional(),refundAmount:z.string().optional(),scanId:z.string().min(1).optional(),
  scanDate:z.iso.date().optional(),market:z.string().optional(),
}).refine(row=>Boolean(row.refundId)===Boolean(row.refundAmount),"En refundering kræver et stabilt id og beløb.").refine(row=>Boolean(row.scanId)===Boolean(row.scanDate),"Et besøg kræver et stabilt scan-id og dato.");
export { ticketInput };
export type { TicketImported };

type WebInput = z.input<typeof webCampaignFactSchema>;
function webKey(row: WebInput) {
  return canonical([row.accountId, row.date, ...webCampaignGrain(row)]);
}
function webValues(row: WebInput) {
  const revenue = row.webRevenue?.replace(/(\.\d*?)0+$/,"$1").replace(/\.$/,"") ?? null;
  return canonical([row.sessions??null,row.checkoutSessions??null,row.purchaseSessions??null,row.purchases??null,revenue,row.sourceTimezone??"unknown"]);
}

export async function importPreview(file:Uint8Array,filename:string,input:unknown,options:{key?:string}={}) {
  const meta=metaSchema.parse(input);
  const kind=fileKind(meta.kind);
  if(["media","ticket"].includes(kind)&&!meta.source) throw new AppError("validation_error","Angiv kildens navn før import.");
  const source=`import:${meta.source??(kind==="web_campaign"?"ga4-utm":kind)}`;
  const table=await parseUpload(file, filename);
  const headers=table.columns.map(normalizedHeader);
  const columnByKey=Object.fromEntries(templates[kind].map(k=>[
    k,headers.findIndex(h=>[meta.mapping?.[k]??k,...(!meta.mapping?.[k]&&names[k]?[names[k]]:[])].map(normalizedHeader).includes(h)),
  ]));
  const existing=["media","ticket","web_campaign"].includes(kind)?[]:await list(kind,{limit:5000,includeArchived:true});
  const existingByKey=new Map(existing.filter(row=>row.data.externalId).map(row=>[`${row.data.source??source}:${row.data.externalId}`,row]));
  const existingWeb = kind==="web_campaign" ? new Map((await readWebCampaigns({source})).map(row=>[webKey(row),row])) : new Map();
  const seen=new Set<string>();
  const preview:PreviewRow[]=table.rows.map((row,index)=>{
    const data:Fields={};
    const errors:Record<string,string>={};
    for(const [key,position] of Object.entries(columnByKey)) {
      if(position<0) continue;
      try{
        const value=transformValue(key,row[position]??null,table.excel1904);
        if(value!==undefined) data[key]=value;
      } catch(problem) {errors[key]=problem instanceof Error?problem.message:"Ugyldig værdi.";}
    }
    if (meta.defaultCurrency && data.currency===undefined && ["media","budget","ticket"].includes(kind)) data.currency=meta.defaultCurrency;
    if (kind==="media") {
      Object.assign(data,{source,accountId:data.accountId??"manual",spend:data.spend??null,externalId:data.externalId??[data.date,data.accountId??"manual",data.campaignId??"",data.channel??""].join("/"),
        grain:data.campaignId?"campaign":"account",quality:"ok",funding:"cash"});
      if(!data.currency||!/^[A-Z]{3}$/.test(String(data.currency))) errors.currency="Angiv valuta.";
      if (data.spend===null) errors.spend="Angiv faktisk omkostning.";
    }
    if (kind==="web_campaign") Object.assign(data,{source,accountId:data.accountId??"GA4",currency:data.currency??meta.defaultCurrency??(data.webRevenue==null?"DKK":undefined)});
    if (kind==="campaign") data.source??=source;
    if (kind==="campaign"||kind==="ticket") if(!data.externalId) errors.externalId="Angiv et stabilt kilde-id.";
    if (kind==="experiment_observation"&&data.value===undefined) data.value=null;
    const schema=kind==="media"?mediaFactSchema:kind==="ticket"?ticketInput:kind==="web_campaign"?webCampaignFactSchema:recordSchemas[kind];
    const parsed=schema.safeParse(data);
    if(!parsed.success) for(const issue of parsed.error.issues) errors[issue.path.join(".")||"row"]=issue.message;
    if(Object.keys(errors).length) return {index:index+2,state:"rejected",errors};
    const accepted=parsed.data as Fields;
    if(kind==="web_campaign") {
      const row=webCampaignFactSchema.parse(accepted);
      const key=webKey(row);
      if(seen.has(key)) return {index:index+2,state:"rejected",errors:{utmCampaign:"Samme dag, GA4-ejendom, UTM og opdeling forekommer flere gange."}};
      seen.add(key);
      const before=existingWeb.get(key);
      return {index:index+2,state:before?(webValues(before)===webValues(row)?"unchanged":"changed"):"new",data:accepted,before};
    }
    if(kind==="ticket") accepted.subject=pseudonymousBuyer(String(accepted.subject),source);
    const external=(data.externalId??[data.experimentId,data.unitId,data.date,data.name].filter(Boolean).join("/")).toString();
    const matchKey=`${data.source??source}:${external}`;
    const match=existingByKey.get(matchKey);
    const id=match?.id??uuidFor(`import:${kind}:${matchKey}`);
    if(seen.has(matchKey)) return {index:index+2,state:"rejected",errors:{externalId:"Nøglen forekommer flere gange i filen."}};
    seen.add(matchKey);
    if(match?.archivedAt) return {index:index+2,state:"rejected",errors:{externalId:"Registreringen er arkiveret. Gendan den, før den erstattes."}};
    assertStorable(accepted);
    const state=match?Object.entries(accepted).every(([k,v])=>canonical(match.data[k])===canonical(v))?"unchanged":"changed":"new";
    return {index:index+2,id,version:match?.version,state,data:accepted,before:match?.data};
  });
  const clean=JSON.parse(JSON.stringify(preview)) as PreviewRow[];
  const details={name:filename.replace(/[^a-zA-ZÆØÅæøå0-9._-]/g,"_").slice(0,180),kind,source,checksum:digest(file),columns:table.columns,
    mapping:Object.fromEntries(Object.entries(columnByKey).filter(([,i])=>i>=0).map(([k,i])=>[k,table.columns[i]])),
    rows:clean,total:clean.length,rejected:clean.filter(x=>x.state==="rejected").length,new:clean.filter(x=>x.state==="new").length,
    changed:clean.filter(x=>x.state==="changed").length,unchanged:clean.filter(x=>x.state==="unchanged").length};
  const {db}=await connection();
  const row=await db.transaction(tx=>withIdempotency(tx,"import-preview",options.key,{meta,checksum:details.checksum},()=>createInTransaction(tx,"import_preview",{...details,expiresAt:new Date(Date.now()+86400_000).toISOString()})));
  return {id:row.id,...row.data};
}
const commitSchema=z.object({rows:z.array(z.number().int().min(2)).max(12000).optional(),allowPartial:z.boolean().optional()});
export async function commitImport(id:string,input:unknown) {
  const raw=commitSchema.parse(input);
  const requested={rows:raw.rows?[...new Set(raw.rows)].sort((a,b)=>a-b):undefined,allowPartial:raw.allowPartial===true};
  const requestKey=`${id}:${digest(canonical({rows:requested.rows?[...new Set(requested.rows)].sort((a,b)=>a-b):null,allowPartial:requested.allowPartial===true}))}`;
  const {db}=await connection();
  return db.transaction(tx=>withIdempotency(tx,"import-commit",requestKey,requested,async()=>{
    const preview=await getInTransaction(tx,"import_preview",id,{lock:true});
    if(!preview || new Date(String(preview.data.expiresAt))<=new Date()) throw new AppError("import_expired","Forhåndsvisningen er udløbet. Indlæs filen igen.",410);
    const rows=preview.data.rows as PreviewRow[];
    const rejected=rows.filter(row=>row.state==="rejected");
    if((rejected.length||requested.rows)&&!requested.allowPartial) throw new AppError("partial_import_requires_confirmation","Vælg delvis import for at udelade rækker.",422);
    const wanted=requested.rows?new Set(requested.rows):null;
    const selected=rows.filter(row=>!wanted||wanted.has(row.index)).filter(row=>row.state!=="rejected");
    if(!selected.length) throw new AppError("validation_error","Der er ingen gyldige valgte rækker.");
    const source=String(preview.data.source);
    const kind=fileKind(preview.data.kind);
    const changed=selected.filter(row=>row.state!=="unchanged");
    const importsKey=`import-lock:${source}:${kind}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${importsKey}, 0))`);
    if (kind==="media"&&changed.length) {
      const incoming=changed.map(x=>mediaFactSchema.parse(x.data));
      const days=incoming.map(x=>x.date).sort();
      const start=days[0],end=days.at(-1)!;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`snapshot:${source}:all`}, 0))`);
      const existing=await readMedia({source,from:start,to:end},tx);
      const clean=new Map(existing.map(x=>[`${x.accountId}/${x.date}/${x.externalId}`,mediaFactSchema.parse(x)]));
      for (const item of incoming) clean.set(`${item.accountId}/${item.date}/${item.externalId}`,item);
      await publishSnapshot(source,{start,end},{media:[...clean.values()]},{coverage:"partial",fields:{importId:id,providers:[source]}},tx);
    } else if(kind==="web_campaign"&&changed.length) {
      const incoming=changed.map(item=>({row:webCampaignFactSchema.parse(item.data),before:item.before?webCampaignFactSchema.parse(item.before):undefined}));
      const days=incoming.map(({row})=>row.date).sort();
      const start=days[0],end=days.at(-1)!;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`snapshot:${source}:all`}, 0))`);
      const existing=await readWebCampaigns({source,from:start,to:end},tx);
      const merged=new Map(existing.map(row=>[webKey(row),webCampaignFactSchema.parse(row)]));
      for(const {row,before} of incoming) {
        const key=webKey(row);
        const latest=merged.get(key);
        if(latest && webValues(latest)!==webValues(row) && (!before || webValues(latest)!==webValues(before))) {
          throw new AppError("version_conflict","UTM-data blev ændret siden forhåndsvisningen. Indlæs filen igen.",409);
        }
        merged.set(key,row);
      }
      await publishSnapshot(source,{start,end},{webCampaigns:[...merged.values()]},{coverage:"partial",fields:{importId:id,providers:[source],definition:"ga4_utm_session"}},tx);
    } else if(kind==="ticket"&&changed.length) {
      await saveImportedTickets(tx,source,changed.map(x=>ticketInput.parse(x.data)));
    } else if(!["media","ticket","web_campaign"].includes(kind)) {
      for(const item of changed) {
        if(kind==="experiment_observation" && !await getInTransaction(tx,"experiment",String(item.data?.experimentId))) throw new AppError("validation_error","Et forsøgs-id refererer til et ukendt forsøg.");
        const prior=await getInTransaction(tx,kind,item.id!);
        if (kind==="seo_plan" && item.data?.url) {
          const url=new URL(String(item.data.url));
          if (url.protocol!=="https:") throw new AppError("validation_error","Brug HTTPS til landingssider.");
        }
        if(item.version && prior) await patchInTransaction(tx,kind,prior.id,item.version,item.data!);
        else if(prior && canonical(prior.data)!==canonical(item.data)) throw new AppError("version_conflict","En registrering er ændret siden importens forhåndsvisning.",409);
        else if(!prior) await createInTransaction(tx,kind,item.data!,{id:item.id,key:`import:${id}:${item.index}`});
      }
    }
    return {id,kind,source,imported:changed.length,unchanged:selected.length-changed.length,rejected:rejected.map(x=>x.index),committedAt:new Date().toISOString()};
  }));
}
