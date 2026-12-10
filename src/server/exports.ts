import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { exportData, create, get } from "../db/store";
import { AppError } from "./contracts";
import { digest } from "./files";

const pathFor=(id:string)=>resolve(process.env.APP_EXPORT_DIR||"work/exports",`${z.uuid().parse(id)}.json`);
export async function generateExport(id:string) {
  const current=await get("export",id);
  if(current) return {id,...current.data};
  const payload=await exportData();
  const bytes=Buffer.from(JSON.stringify(payload),"utf8");
  const target=pathFor(id);
  await mkdir(resolve(target,".."),{mode:0o700,recursive:true});
  const partial=target+".partial";
  await writeFile(partial,bytes,{mode:0o600});
  await rename(partial,target);
  const data={name:`intelligence-backup-${id.slice(0,8)}.json`,size:bytes.length,checksum:digest(bytes),download_url:`/api/v1/exports/${id}/download`};
  await create("export",data,{id,key:id,actor:"worker"});
  return {id,...data};
}
export async function downloadExport(id:string) {
  const item=await get("export",id);
  if(!item||item.archivedAt) throw new AppError("not_found","Eksporten findes ikke.",404);
  const bytes=await readFile(pathFor(id)).catch(()=>null);
  if(!bytes||digest(bytes)!==item.data.checksum) throw new AppError("export_unavailable","Eksportfilen mangler eller kan ikke verificeres. Generér en ny eksport.",410);
  return {body:new Uint8Array(bytes),name:String(item.data.name),mime:"application/json; charset=utf-8"};
}
