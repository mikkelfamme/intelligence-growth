// Alarmer: brugerens egne tærskler for dagens og gårsdagens tal.
//
// Ren logik uden I/O. En alarm gemmes som indstilling (kind "alert") og vurderes, hver gang
// forsiden henter dagsbriefen. Intet sendes ud af appen: en udløst alarm vises på forsiden og
// i dagsopsummeringen. Har brugeren ingen egne alarmer, bruges tre standardalarmer.

import { formatChange, formatValue, todayMetrics, type BriefMetric } from "./today";

export type AlertBasis = "normal" | "last_week" | "today_so_far" | "value";
export type AlertCondition = "above" | "below";
export type AlertSeverity = "info" | "attention" | "critical";

export type AlertRule = {
  id: string;
  name: string;
  metric: string;
  basis: AlertBasis;
  condition: AlertCondition;
  /** Procent for ændringer (25 = 25 %), ellers en absolut værdi i nøgletallets enhed. */
  threshold: number;
  severity: AlertSeverity;
  active: boolean;
  standard?: boolean;
};

export type TriggeredAlert = {
  id: string; name: string; metric: string; severity: AlertSeverity; standard: boolean;
  observed: number; threshold: number; text: string;
};

export type AlertResult = { triggered: TriggeredAlert[]; checked: number; unavailable: string[]; usingStandard: boolean };

export const alertBases: Array<[AlertBasis, string]> = [
  ["normal", "I går mod normal for ugedagen"],
  ["last_week", "I går mod samme dag sidste uge"],
  ["today_so_far", "I dag indtil nu mod i går til samme tid"],
  ["value", "I går, absolut værdi"],
];

export const standardAlerts: AlertRule[] = [
  { id: "standard-orders", name: "Færre ordrer end normalt", metric: "orders", basis: "normal", condition: "below", threshold: 25, severity: "attention", active: true, standard: true },
  { id: "standard-cpa", name: "Dyrere ordrer end normalt", metric: "cpa", basis: "normal", condition: "above", threshold: 30, severity: "attention", active: true, standard: true },
  { id: "standard-spend-today", name: "Højt forbrug i dag", metric: "spend", basis: "today_so_far", condition: "above", threshold: 40, severity: "attention", active: true, standard: true },
];

const severityRank: Record<AlertSeverity, number> = { critical: 0, attention: 1, info: 2 };

function observed(metric: BriefMetric, basis: AlertBasis): number | null {
  if (basis === "normal") return metric.yesterday.changeVsBaseline;
  if (basis === "last_week") return metric.yesterday.changeVsLastWeek;
  if (basis === "value") return metric.yesterday.value;
  const today = metric.today;
  if (!today || today.value === null || !today.comparisonSoFar) return null;
  return (today.value - today.comparisonSoFar) / today.comparisonSoFar;
}

const describe: Record<AlertBasis, string> = {
  normal: "normalen for ugedagen",
  last_week: "samme dag sidste uge",
  today_so_far: "i går til samme tid",
  value: "",
};

export function alertText(rule: AlertRule, metric: BriefMetric, value: number) {
  const label = metric.label;
  if (rule.basis === "value") {
    const word = rule.condition === "above" ? "over" : "under";
    return `${label} i går var ${formatValue(value, metric.unit)}, ${word} grænsen på ${formatValue(rule.threshold, metric.unit)}.`;
  }
  const word = value >= 0 ? "over" : "under";
  const when = rule.basis === "today_so_far" ? "i dag indtil nu" : "i går";
  return `${label} ${when} lå ${formatChange(Math.abs(value))} ${word} ${describe[rule.basis]} (grænse ${rule.threshold} %).`;
}

export function evaluateAlerts(metrics: BriefMetric[], rules: AlertRule[]): AlertResult {
  const own = rules.filter((rule) => !rule.standard);
  const usingStandard = own.length === 0;
  const active = (usingStandard ? standardAlerts : own).filter((rule) => rule.active);
  const triggered: TriggeredAlert[] = [];
  const unavailable: string[] = [];
  for (const rule of active) {
    const metric = metrics.find((entry) => entry.key === rule.metric);
    const value = metric ? observed(metric, rule.basis) : null;
    if (!metric || value === null || !Number.isFinite(value)) { unavailable.push(rule.name); continue; }
    const limit = rule.basis === "value" ? rule.threshold : rule.threshold / 100;
    const hit = rule.condition === "above" ? value > limit : rule.basis === "value" ? value < limit : value < -limit;
    if (!hit) continue;
    triggered.push({
      id: rule.id, name: rule.name, metric: rule.metric, severity: rule.severity, standard: Boolean(rule.standard),
      observed: value, threshold: rule.threshold, text: alertText(rule, metric, value),
    });
  }
  triggered.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);
  return { triggered, checked: active.length, unavailable, usingStandard };
}

/** Læs en gemt indstilling som alarm. Ugyldige eller ufuldstændige indstillinger springes over. */
export function alertFromSetting(id: string, data: Record<string, unknown>): AlertRule | null {
  const metric = String(data.metric ?? "");
  const basis = String(data.basis ?? "") as AlertBasis;
  const condition = String(data.condition ?? "") as AlertCondition;
  const threshold = Number(data.threshold);
  if (!todayMetrics.some((spec) => spec.key === metric)) return null;
  if (!alertBases.some(([key]) => key === basis) || !["above", "below"].includes(condition) || !Number.isFinite(threshold) || threshold < 0) return null;
  const severity = (["info", "attention", "critical"].includes(String(data.severity)) ? data.severity : "attention") as AlertSeverity;
  const spec = todayMetrics.find((entry) => entry.key === metric)!;
  return {
    id, metric, basis, condition, threshold, severity,
    name: String(data.name ?? "").trim() || `${spec.label} ${condition === "above" ? "over" : "under"} ${threshold}${basis === "value" ? "" : " %"}`,
    active: data.active !== false,
  };
}

export function severityLabel(severity: AlertSeverity) {
  return severity === "critical" ? "Kritisk" : severity === "attention" ? "Opmærksomhed" : "Information";
}
