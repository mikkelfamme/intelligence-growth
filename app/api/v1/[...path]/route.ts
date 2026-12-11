import { apiRequest } from "@/server/api";

export const runtime="nodejs";
export const dynamic="force-dynamic";

type Context={params:Promise<{path:string[]}>};
async function route(request:Request,{params}:Context) {
  return apiRequest(request,(await params).path);
}
export const GET=route;
export const POST=route;
export const PATCH=route;
