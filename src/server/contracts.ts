import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { campaignRecordSchema } from "../domain/campaigns";
import { keywordRecordSchema } from "../domain/keywords";
import { seoCheckSchema } from "../domain/seo-checks";

export type Fields = Record<string, unknown>;
export const fieldsSchema = z.record(z.string().max(90), z.unknown());
export const ibKey = z.string().trim().regex(/^[A-Za-z0-9_.:/-]{1,180}$/);
export const isoDay = z.iso.date();
export const money = z.union([z.string().regex(/^-?\d{1,15}(?:\.\d{1,8})?$/),z.number().finite()]).transform(String);
export const nonnegativeMoney = money.refine(value => Number(value) >= 0, "Indtast et beløb på mindst nul.");
export const channel = z.enum(["ads", "organic", "landing", "combined", "llm"]);
const name = z.string().trim().min(1).max(240);
const freeText = z.string().max(10000);
const dimensions = { product: name.nullish(), market: name.nullish(), channel: name.nullish(), accountId: name.nullish() };
const title = z.object({name}).loose();
export const recordSchemas: Record<string, z.ZodType> = {
  action: z.object({
    title: name, description: freeText.optional(), status: z.enum(["new","investigating","decided","planned","done","awaiting_followup","closed","rejected","ny","undersøges","besluttet","planlagt","udført","afventer opfølgning","afsluttet","afvist"]).optional(),
    priority: z.union([z.number().finite(), z.string().max(40)]).optional(), dueDate: isoDay.nullish(), note: freeText.optional(),
    decision: z.union([freeText,fieldsSchema]).optional(), rationale: freeText.optional(), followUpDays: z.array(z.number().int().min(1).max(365)).max(10).optional(),
    snoozedUntil: z.iso.datetime({offset:true}).nullish(),
  }).loose(),
  budget: z.object({
    name, budget: nonnegativeMoney, from:isoDay,to:isoDay,currency:z.string().regex(/^[A-Z]{3}$/),
    ...dimensions, parentId:z.uuid().nullish(), type:name.optional(),
    weights:z.record(isoDay,z.union([z.number().nonnegative(),nonnegativeMoney])).optional(),
    commitments:z.array(z.object({amount:nonnegativeMoney,includedInSpend:z.boolean().optional(),name:name.optional()})).max(300).optional(),
    identifiedSpend:nonnegativeMoney.nullish(), addressableSpend:nonnegativeMoney.nullish(), hypotheticalSaving:nonnegativeMoney.nullish(),
    observedSpendChange:money.nullish(), estimatedRevenueChange:money.nullish(), estimatedMarginChange:money.nullish(),
    savingAssumptions:freeText.nullish(), observedSpendEvidence:freeText.nullish(),
  }).loose()
    .refine(value=>value.from<=value.to,"Slutdatoen skal ligge på eller efter startdatoen.")
    .refine(value=>value.hypotheticalSaving==null||Boolean(value.savingAssumptions?.trim()),{path:["savingAssumptions"],message:"En hypotetisk besparelse kræver antagelser."})
    .refine(value=>value.observedSpendChange==null||Boolean(value.observedSpendEvidence?.trim()),{path:["observedSpendEvidence"],message:"Angiv kilden til den observerede udgiftsændring."}),
  audience: title,
  campaign: campaignRecordSchema,
  keyword: keywordRecordSchema,
  seo_check: seoCheckSchema,
  seo_plan: z.object({name,url:z.url().max(2048),campaignStart:isoDay,plannedDate:isoDay.nullish(),publishedDate:isoDay.nullish(),verified:z.boolean().optional(),channels:z.array(channel).min(1).max(5),...dimensions}).loose(),
  experiment: z.object({name,method:z.enum(["binary","revenue","exclusion","cluster","matched_geo","landing_ab","before_after","platform_lift"])}).loose(),
  journey: z.object({name,graph:fieldsSchema}).loose(),
  scenario: z.object({name,type:z.enum(["budget","assumptions","model"]),budget:nonnegativeMoney,channels:z.array(fieldsSchema).min(1).max(80)}).loose(),
  connection: z.object({name,provider:name,config:fieldsSchema.optional()}).loose(),
  model:title,
  report:title,
  setting:z.object({name,kind:name}).loose(),
  daily_note:z.object({date:isoDay,text:freeText,objectId:z.uuid().optional()}).loose(),
  context:z.object({name,date:isoDay}).loose(),
  experiment_observation:z.object({experimentId:z.uuid(),date:isoDay,unitId:name,value:z.number().nullable(),group:name}).loose(),
};

export const scopeSchema = z.object({
  from:isoDay.optional(),to:isoDay.optional(),compareFrom:isoDay.optional(),compareTo:isoDay.optional(),
  comparison:z.enum(["previous","last_year","manual"]).optional(),
  product:name.optional(),market:name.optional(),channel:name.optional(),currency:z.string().regex(/^[A-Z]{3}$/).optional(),
});

export type Scope = z.infer<typeof scopeSchema> & {from:string;to:string};
export function appAsOf(mode: string): string {
  if (mode === "demo" && process.env.DEMO_USE_REAL_TIME !== "true") {
    return new Date(process.env.DEMO_AS_OF ?? "2026-11-24T08:00:00.000Z").toISOString();
  }
  return new Date().toISOString();
}
export function localDay(asOf: string): Temporal.PlainDate {
  return Temporal.Instant.from(asOf).toZonedDateTimeISO("Europe/Copenhagen").toPlainDate();
}
export function scopeFor(input: unknown, asOf: string): Scope {
  const normalized=input&&typeof input==="object"?Object.fromEntries(Object.entries(input).filter(([,value])=>value!==""&&value!=null)):input;
  const opts=scopeSchema.parse(normalized);
  const today=localDay(asOf);
  const from=opts.from??today.subtract({days:28}).toString();
  const to=opts.to??today.subtract({days:1}).toString();
  if (from>to) {
    throw new AppError("validation_error","Vælg en periode med start før slut.",422);
  }
  if ((opts.compareFrom && !opts.compareTo) || (!opts.compareFrom && opts.compareTo) || (opts.compareFrom && opts.compareTo && opts.compareFrom>opts.compareTo)) {
    throw new AppError("validation_error","Sammenligningsperioden kræver gyldig start- og slutdato.",422);
  }
  return {...opts,from,to};
}

export class AppError extends Error {
  constructor(readonly code:string,message:string,readonly status=422,readonly retryable=false,readonly details?:unknown) {
    super(message);
    this.name="AppError";
  }
}

export function checkedObject(value:unknown): Fields {
  return fieldsSchema.parse(value);
}

export function assertStorable(value: unknown, depth = 0): void {
  if (depth>30) throw new AppError("validation_error","Indholdet er indlejret for dybt.");
  if (!value || typeof value!=="object") return;
  for (const [key,child] of Object.entries(value)) {
    if (/^(?:api[-_]?key|private[-_]?key|client[-_]?secret|access[-_]?token|refresh[-_]?token|password|secret|authorization|raw[-_]?email|phone[-_]?number)$/i.test(key)) {
      throw new AppError("validation_error","Hemmelige nøgler og rå kontaktdata hører til i den sikre serveropsætning.");
    }
    if (["__proto__","constructor","prototype"].includes(key)) {
      throw new AppError("validation_error","Feltets navn er reserveret.");
    }
    assertStorable(child,depth+1);
  }
}
