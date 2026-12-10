import { Temporal } from "@js-temporal/polyfill";
import { connection } from "../db/client";
import { AppError } from "./contracts";

export function localQuotaDates(asOf=new Date()) {
  const clock=Temporal.Instant.from(asOf.toISOString()).toZonedDateTimeISO("Europe/Copenhagen");
  return {day:clock.toPlainDate().toString(),month:`${clock.year}-${String(clock.month).padStart(2,"0")}`,minute:asOf.toISOString().slice(0,16)};
}
export type Reservation={resource:string;window:string;amount:number;limit:number};
export async function reserveQuota(requests:Reservation[]):Promise<void> {
  if (requests.some(x=>!Number.isFinite(x.amount) || x.amount<0 || !Number.isFinite(x.limit) || x.limit<=0 || x.amount>x.limit)) {
    throw new AppError("cost_limit","Et forbrugsloft mangler, eller forespørgslen overskrider grænsen.",429);
  }
  const {pool}=await connection();
  const client=await pool.connect();
  try {
    await client.query("begin");
    for(const reservation of [...requests].sort((a,b)=>`${a.resource}/${a.window}`.localeCompare(`${b.resource}/${b.window}`))) {
      const result=await client.query(
        `insert into public.growth_limit_lease(bucket,period,used) values ($1,$2,$3)
         on conflict(bucket,period) do update set used=growth_limit_lease.used+excluded.used
         where growth_limit_lease.used+excluded.used <= $4 returning used`,[reservation.resource,reservation.window,reservation.amount,reservation.limit]);
      if(result.rowCount!==1) throw new AppError("cost_limit",`Forbrugsloftet for ${reservation.resource} er nået.`,429);
    }
    await client.query("commit");
  } catch(error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
export async function reserveBigQueryBytes(bytes:number,dailyLimit:number) {
  const day=localQuotaDates().day;
  await reserveQuota([{resource:"BigQuery",window:day,amount:bytes,limit:dailyLimit}]);
  let settled=false;
  return async (billedBytes:number) => {
    if(settled||!Number.isSafeInteger(billedBytes)||billedBytes<0||billedBytes>bytes) return;
    settled=true;
    if(billedBytes===bytes) return;
    const {pool}=await connection();
    await pool.query("update public.growth_limit_lease set used=used-$2 where bucket='BigQuery' and period=$1 and used >= $2",[day,bytes-billedBytes]);
  };
}
export function numericSetting(value:unknown,fallback:number,min:number,max:number) {
  if (value===undefined || value==="") return fallback;
  const num=Number(value);
  if (!Number.isFinite(num)||num<min||num>max) throw new AppError("validation_error","En ressourcegrænse er ugyldig.");
  return num;
}
