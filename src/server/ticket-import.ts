import { createHmac } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import { putTicketData } from "../db/tickets";
import { publishSnapshot } from "../db/facts";
import type { CanonicalFacts } from "../db/facts";
import type { Transaction } from "../db/store";
import type { TicketImported } from "./imports";
import { AppError } from "./contracts";

export function pseudonymousBuyer(value:string,source:string) {
  const key=Buffer.from(process.env.IDENTITY_HMAC_KEY??"","base64");
  const version=process.env.IDENTITY_HMAC_KEY_VERSION??"1";
  if(key.length!==32 || !/^[A-Za-z0-9._-]{1,32}$/.test(version)) throw new AppError("setup_required","Billetimport kræver en gyldig servernøgle til pseudonymisering.",503);
  return `${version}:${createHmac("sha256",key).update(JSON.stringify([version,source,"subject",value])).digest("base64url")}`;
}
const instant=(date:string)=>Temporal.PlainDate.from(date).toZonedDateTime({timeZone:"Europe/Copenhagen",plainTime:"12:00"}).toInstant().toString();
export async function saveImportedTickets(tx:Transaction,source:string,rows:TicketImported[]) {
  const incoming=rows.map(row=>{
    const orderAt=instant(row.date);
    const ticketRef=`${row.externalId}/ticket`;
    const lineId=`${row.externalId}/line`;
    const refundAt=row.refundAmount!==undefined?instant(row.date):undefined;
    return {row,orderAt,ticketRef,lineId,refundAt};
  });
  const result=await putTicketData({
    orders:incoming.map(({row,orderAt,ticketRef,lineId,refundAt})=>({
      source,sourceOrderId:row.externalId,buyerKey:row.subject,orderAt,currency:row.currency,amount:row.amount,
      state:row.status as "paid"|"pending"|"cancelled"|"partial_refund"|"refunded",market:row.market,
      lines:[{sourceLineId:lineId,product:row.product,quantity:row.quantity,price:row.amount,taxBasis:"unknown",bookedFor:row.visitDate,ticketRef}],
      refunds:row.refundId&&row.refundAmount&&refundAt?[{sourceRefundId:row.refundId,sourceLineId:lineId,amount:row.refundAmount,occurredAt:refundAt,state:"processed" as const,quantity:row.status==="refunded"?row.quantity:null}]:[],
    })),
    visits:incoming.flatMap(({row,ticketRef})=>row.scanId&&row.scanDate?[{source,sourceScanId:row.scanId,ticketRef,occurredAt:instant(row.scanDate),definition:"entry" as const}]:[]),
  },tx);
  const guestEvents:NonNullable<CanonicalFacts["events"]>=[];
  for(const {row,ticketRef,orderAt,refundAt} of incoming) {
    const base={source,subjectKey:row.subject,orderKey:row.externalId,ticketKey:ticketRef,schemaVersion:"1.0" as const};
    if(["paid","refunded","partial_refund"].includes(row.status)) guestEvents.push({...base,sourceEventId:`paid/${row.externalId}`,type:"order_paid",occurredAt:orderAt,properties:{product:row.product,visitDate:row.visitDate??null,qualifyingTicket:row.product==="day_ticket"}});
    if(row.refundAmount&&row.refundId&&refundAt) guestEvents.push({...base,sourceEventId:`refund/${row.refundId}`,type:"order_refunded",occurredAt:refundAt,properties:{full:row.status==="refunded"}});
    if(row.scanId&&row.scanDate) guestEvents.push({...base,sourceEventId:`scan/${row.scanId}`,type:"ticket_scanned",occurredAt:instant(row.scanDate),properties:{verified:true}});
  }
  const dates=rows.map(x=>x.date).sort();
  if(guestEvents.length) await publishSnapshot(source,{start:dates[0],end:dates.at(-1)!},{events:guestEvents},{coverage:"partial",fields:{sourceKind:"ticket_import"}},tx);
  return result;
}
