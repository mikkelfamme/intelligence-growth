import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { AppError } from "./contracts";

function key() {
  const bytes=Buffer.from(process.env.APP_ENCRYPTION_KEY??"","base64");
  if(bytes.length!==32) throw new AppError("setup_required","Store importer kræver en servernøgle til midlertidige filer.",503);
  return bytes;
}
export function protectUpload(content:Uint8Array) {
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",key(),iv);
  const encrypted=Buffer.concat([cipher.update(content),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString("base64");
}
export function openUpload(payload:string) {
  const protectedBytes=Buffer.from(payload,"base64");
  const cipher=createDecipheriv("aes-256-gcm",key(),protectedBytes.subarray(0,12));
  cipher.setAuthTag(protectedBytes.subarray(12,28));
  try {
    return Buffer.concat([cipher.update(protectedBytes.subarray(28)),cipher.final()]);
  } catch {throw new AppError("invalid_upload","Den midlertidige importfil kunne ikke åbnes.",422);}
}
