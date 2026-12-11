// Dagens tal. I produktion hentes de live fra GA4, Google Ads og Meta med få minutters cache
// (se src/data/providers.ts). I demo beregnes opdigtede, tydeligt mærkede værdier.

import type { TodayValue } from "../domain/today";
import { cached } from "./cache";

export type LiveStatus = "ok" | "partial" | "unavailable" | "demo";
export type LiveToday = {
  status: LiveStatus;
  asOf: string;
  values: Record<string, TodayValue | null>;
  providers: Array<{ id: string; label: string; status: "ok" | "error" | "not_configured"; message?: string; metrics: string[] }>;
  reason?: string;
};

export type LiveProvider = {
  id: string;
  label: string;
  metrics: string[];
  configured: () => boolean;
  /** Dagens værdier indtil nu og, hvis kilden kan, i går til samme klokkeslæt. */
  fetch: (today: string, asOf: string) => Promise<Record<string, { value: number | null; comparisonSoFar?: number | null }>>;
};

export const LIVE_TTL_MS = 3 * 60_000;

/** Andel af en normal dag, der er gået. Bruges kun til demo og som grov vejledning. */
export function dayFraction(asOf: string, timeZone = "Europe/Copenhagen") {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(asOf));
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0) + Number(parts.find((part) => part.type === "minute")?.value ?? 0) / 60;
  return Math.min(1, Math.max(0, (hour - 7) / 15));
}

function jitter(key: string) {
  let hash = 2166136261;
  for (const char of key) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return 0.85 + ((hash >>> 0) % 300) / 1000;
}

export function demoToday(today: string, asOf: string, reference: Record<string, number | null>): LiveToday {
  const fraction = dayFraction(asOf);
  const values: Record<string, TodayValue | null> = {};
  for (const [key, value] of Object.entries(reference)) {
    if (value === null) { values[key] = null; continue; }
    const expected = value * fraction;
    values[key] = { value: Math.round(expected * jitter(today + key)), comparisonSoFar: Math.round(expected), asOf, origin: "demo", source: "demo" };
  }
  return { status: "demo", asOf, values, providers: [{ id: "demo", label: "Demodata", status: "ok", metrics: Object.keys(reference) }] };
}

export async function liveToday(options: {
  mode: string; today: string; asOf: string; reference: Record<string, number | null>; providers?: LiveProvider[];
}): Promise<LiveToday> {
  if (options.mode === "demo") return demoToday(options.today, options.asOf, options.reference);
  const providers = options.providers ?? [];
  const configured = providers.filter((provider) => provider.configured());
  if (!configured.length) {
    return {
      status: "unavailable", asOf: options.asOf, values: {},
      providers: providers.map((provider) => ({ id: provider.id, label: provider.label, status: "not_configured", metrics: provider.metrics })),
      reason: "Ingen live-forbindelse er sat op. Dagens tal vises, når GA4, Google Ads eller Meta er forbundet på serveren.",
    };
  }
  const results = await Promise.allSettled(configured.map((provider) =>
    cached(`live:${provider.id}:${options.today}`, LIVE_TTL_MS, () => provider.fetch(options.today, options.asOf))));
  const values: Record<string, TodayValue | null> = {};
  const report: LiveToday["providers"] = [];
  results.forEach((result, index) => {
    const provider = configured[index];
    if (result.status === "rejected") {
      report.push({ id: provider.id, label: provider.label, status: "error", metrics: provider.metrics, message: "Kilden svarede ikke. Prøv igen om lidt." });
      return;
    }
    report.push({ id: provider.id, label: provider.label, status: "ok", metrics: provider.metrics });
    for (const [key, entry] of Object.entries(result.value.value)) {
      const prior = values[key];
      const value = entry.value === null ? prior?.value ?? null : (prior?.value ?? 0) + entry.value;
      const comparison = entry.comparisonSoFar == null ? prior?.comparisonSoFar ?? null : (prior?.comparisonSoFar ?? 0) + entry.comparisonSoFar;
      values[key] = { value, comparisonSoFar: comparison, asOf: options.asOf, origin: "live", source: prior ? `${prior.source}+${provider.id}` : provider.id };
    }
  });
  for (const provider of providers.filter((entry) => !entry.configured())) {
    report.push({ id: provider.id, label: provider.label, status: "not_configured", metrics: provider.metrics });
  }
  const failed = report.some((entry) => entry.status === "error");
  return { status: failed ? "partial" : "ok", asOf: options.asOf, values, providers: report };
}
