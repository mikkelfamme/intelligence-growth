// Historik til og med i går til forsiden.
//
// HISTORY_SOURCE=bigquery: læser den lille forudberegnede tabel agg_daily_kpi (én række pr. dag),
//   som opdateres af deploy/bigquery/agg_daily_kpi.sql via en planlagt forespørgsel.
//   En sidevisning scanner derfor kilobytes, ikke de tunge views i martet.
// Ellers (standard, demo og test): de publicerede fakta i PostgreSQL via scopeFacts/dailyFacts.

import { workspaceConfig } from "../config/workspace";
import { BIGQUERY_READ_SCOPE, googleAccessToken } from "../integrations/google-auth";
import { requestJson } from "../integrations/http";
import type { SourceRuntime } from "../integrations/source-contract";

export type HistoryRow = {
  date: string;
  spend: number | null;
  clicks: number | null;
  impressions: number | null;
  revenue: number | null;
  orders: number | null;
  revenueSource: "orders" | "ga4" | null;
};

export type HistorySource = "postgres" | "bigquery";

/** Lille tabel: loftet er bevidst lavt, så en fejlkonfiguration mod et tungt view afvises af BigQuery. */
export const HISTORY_MAX_BYTES = 50 * 1024 * 1024;
export const HISTORY_TABLE = "agg_daily_kpi";

export function historySource(env: Readonly<Record<string, string | undefined>> = process.env, mode = env.APP_MODE): HistorySource {
  if (mode === "demo" || mode === "test") return "postgres";
  return env.HISTORY_SOURCE === "bigquery" ? "bigquery" : "postgres";
}

const identifier = /^[A-Za-z][A-Za-z0-9_-]{0,1023}$/;
const date = /^\d{4}-\d{2}-\d{2}$/;

type QueryReply = {
  jobComplete?: boolean;
  schema?: { fields?: Array<{ name?: string }> };
  rows?: Array<{ f?: Array<{ v?: string | null }> }>;
};

const numeric = (value: string | null | undefined) => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export function parseHistoryReply(reply: QueryReply): HistoryRow[] {
  if (reply.jobComplete === false) throw new Error("BigQuery-forespørgslen blev ikke færdig i tide.");
  const names = (reply.schema?.fields ?? []).map((field) => field.name ?? "");
  return (reply.rows ?? []).map((row) => {
    const record = Object.fromEntries(names.map((name, index) => [name, row.f?.[index]?.v ?? null]));
    const source = record.revenue_source;
    return {
      date: String(record.date ?? ""),
      spend: numeric(record.spend_dkk), clicks: numeric(record.clicks), impressions: numeric(record.impressions),
      revenue: numeric(record.revenue_dkk), orders: numeric(record.orders),
      revenueSource: source === "orders" || source === "ga4" ? source : null,
    };
  });
}

/** Udfyld manglende dage med tomme rækker, så serierne altid har én række pr. dag. */
export function fillDays(rows: HistoryRow[], from: string, to: string): HistoryRow[] {
  const byDate = new Map(rows.map((row) => [row.date, row]));
  const out: HistoryRow[] = [];
  for (let day = new Date(`${from}T00:00:00Z`); day <= new Date(`${to}T00:00:00Z`); day.setUTCDate(day.getUTCDate() + 1)) {
    const key = day.toISOString().slice(0, 10);
    out.push(byDate.get(key) ?? { date: key, spend: null, clicks: null, impressions: null, revenue: null, orders: null, revenueSource: null });
  }
  return out;
}

export async function bigQueryHistory(from: string, to: string, runtime: SourceRuntime = {}): Promise<HistoryRow[]> {
  const env = runtime.env ?? process.env;
  const project = env.WORKSPACE_BIGQUERY_PROJECT ?? workspaceConfig.bigQueryProject;
  const dataset = env.WORKSPACE_BIGQUERY_DATASET ?? workspaceConfig.bigQueryDataset;
  const location = env.WORKSPACE_BIGQUERY_REGION ?? workspaceConfig.bigQueryRegion;
  const table = env.HISTORY_TABLE ?? HISTORY_TABLE;
  if (![project, dataset, table].every((part) => identifier.test(part)) || !date.test(from) || !date.test(to)) {
    throw new Error("BigQuery-historikken er ikke konfigureret korrekt.");
  }
  const token = await googleAccessToken(BIGQUERY_READ_SCOPE, runtime);
  const reply = await requestJson(`https://bigquery.googleapis.com/bigquery/v2/projects/${project}/queries`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      query: `SELECT CAST(date AS STRING) AS date, spend_dkk, clicks, impressions, revenue_dkk, orders, revenue_source
FROM \`${project}.${dataset}.${table}\` WHERE date BETWEEN @from AND @to ORDER BY date`,
      useLegacySql: false, location, timeoutMs: 8000, maximumBytesBilled: String(HISTORY_MAX_BYTES),
      parameterMode: "NAMED",
      queryParameters: [
        { name: "from", parameterType: { type: "DATE" }, parameterValue: { value: from } },
        { name: "to", parameterType: { type: "DATE" }, parameterValue: { value: to } },
      ],
      labels: { app: "growth", view: "today" },
    }),
  }, { fetch: runtime.fetch, signal: runtime.signal, timeoutMs: 10_000 }) as QueryReply;
  return fillDays(parseHistoryReply(reply), from, to);
}
