// GET /api/v1/today: forsidens dagsbrief.
// Historik til og med i går læses fra de publicerede fakta i PostgreSQL eller, med HISTORY_SOURCE=bigquery,
// fra den forudberegnede tabel agg_daily_kpi (src/data/history.ts). Dagens tal kommer fra live-laget. Svaret har svartider pr. trin, som også sendes som Server-Timing.

import { alertFromSetting, evaluateAlerts, type AlertRule } from "../domain/alerts";
import { buildBrief, shift, type DailyPoint } from "../domain/today";
import { list } from "../db/store";
import { cached, Timing } from "../data/cache";
import { liveToday } from "../data/live";
import { bigQueryHistory, historySource } from "../data/history";
import { liveProviders } from "../data/providers";
import { appAsOf, localDay } from "./contracts";
import { dailyFacts, scopeFacts } from "./marketing";

const HISTORY_DAYS = 35;
const HISTORY_TTL_MS = 10 * 60_000;
const keys = ["spend", "clicks", "impressions", "revenue", "orders"] as const;

export async function todayBrief(mode: string, timing = new Timing()) {
  const asOf = appAsOf(mode);
  const today = localDay(asOf).toString();
  const yesterday = shift(today, -1);
  const from = shift(today, -HISTORY_DAYS);
  const source = historySource(process.env, mode);
  const history = await timing.measure("history", () => cached(`history:${source}:${mode}:${today}`, HISTORY_TTL_MS, async () => {
    if (source === "bigquery") return { rows: await bigQueryHistory(from, yesterday) };
    const result = await scopeFacts({ from, to: yesterday }, mode, { digitalOnly: true });
    return { rows: dailyFacts(result, from, yesterday) };
  }), ({ hit }) => hit ? "cache" : source);
  const rows = history.value.rows;
  const series = Object.fromEntries(keys.map((key) => [key, rows.map((row): DailyPoint => ({ date: row.date, value: row[key] === null ? null : Number(row[key]) }))]));
  const reference = Object.fromEntries(keys.map((key) => [key, series[key].find((point) => point.date === yesterday)?.value ?? null]));
  const live = await timing.measure("live", () => liveToday({ mode, today, asOf, reference, providers: liveProviders() }), (value) => value.status);
  const brief = buildBrief({ today, series, live: live.values });
  const rules = await timing.measure("alerts", async () => (await list("setting", { filters: { kind: "alert" } }))
    .map((entry) => alertFromSetting(entry.id, entry.data))
    .filter((rule): rule is AlertRule => rule !== null));
  const alerts = evaluateAlerts(brief.metrics, rules);
  const fired = alerts.triggered.length;
  const headline = fired ? `${brief.headline} ${fired === 1 ? "1 alarm er" : `${fired} alarmer er`} udløst.` : brief.headline;
  const freshThrough = [...rows].reverse().find((row) => keys.some((key) => row[key] !== null))?.date ?? null;
  const revenueSource = rows.find((row) => row.date === yesterday)?.revenueSource ?? null;
  return {
    ...brief, headline, alerts, asOf, mode, freshThrough, revenueSource, historySource: source,
    live: { status: live.status, asOf: live.asOf, reason: live.reason, providers: live.providers },
    timing: timing.summary,
  };
}
