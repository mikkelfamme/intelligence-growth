import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const auditRoot=path.resolve(".next/static");
const entries=await readdir(auditRoot,{withFileTypes:true,recursive:true});
const chunks=entries.filter(entry=>entry.isFile()&&/\.(?:js|map|json|html)$/.test(entry.name));
const canaries=["growth-canary-oidc-server-only","growth-canary-klaviyo-server-only","growth-canary-ai-server-only","growth-canary-db-server-only"];
if(!chunks.length) throw new Error("Ingen browserfiler fundet i produktionsbygningen.");
for(const chunk of chunks) {
  const data=await readFile(path.join(chunk.parentPath,chunk.name),"utf8");
  if(canaries.some(value=>data.includes(value))) throw new Error("En server-canary forekommer i browserbundtet.");
}
console.log(`${chunks.length} browserfiler kontrolleret mod server-canaries.`);
