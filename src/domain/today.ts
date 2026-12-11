// »I dag«: hvordan går det i dag og i går, hvad har ændret sig?
//
// Ren logik uden I/O. I går sammenlignes med samme ugedag sidste uge og med et normalniveau
// (gennemsnit af op til fire foregående samme ugedage). Reglerne for, hvornår en ændring markeres,
// er bevidst enkle og forklarlige, så brugeren kan se hvorfor et tal er fremhævet.

export type Direction = "up_good" | "down_good" | "neutral";
export type Tone = "good" | "bad" | "neutral";
export type Unit = "DKK" | "count" | "ratio" | "multiple";
export type DailyPoint = { date: string; value: number | null };

export type MetricSpec = {
  key: string; label: string; unit: Unit; direction: Direction;
  /** Mindste værdi i går, før en ændring kan markeres. Beskytter mod støj ved små tal. */
  minVolume: number;
  derived?: { numerator: string; denominator: string; minDenominator: number };
};

export const todayMetrics: MetricSpec[] = [
  { key: "revenue", label: "Omsætning", unit: "DKK", direction: "up_good", minVolume: 1000 },
  { key: "orders", label: "Ordrer", unit: "count", direction: "up_good", minVolume: 20 },
  { key: "spend", label: "Medieforbrug", unit: "DKK", direction: "neutral", minVolume: 200 },
  { key: "clicks", label: "Klik", unit: "count", direction: "up_good", minVolume: 50 },
  { key: "impressions", label: "Eksponeringer", unit: "count", direction: "neutral", minVolume: 1000 },
  { key: "cpa", label: "Medieforbrug pr. ordre", unit: "DKK", direction: "down_good", minVolume: 0, derived: { numerator: "spend", denominator: "orders", minDenominator: 10 } },
  { key: "mer", label: "Omsætning pr. annoncekrone (MER)", unit: "multiple", direction: "up_good", minVolume: 0, derived: { numerator: "revenue", denominator: "spend", minDenominator: 200 } },
  { key: "ctr", label: "Klikrate", unit: "ratio", direction: "up_good", minVolume: 0, derived: { numerator: "clicks", denominator: "impressions", minDenominator: 1000 } },
];

export type DayComparison = {
  date: string;
  value: number | null;
  lastWeek: number | null;
  baseline: number | null;
  baselineDays: number;
  changeVsLastWeek: number | null;
  changeVsBaseline: number | null;
  z: number | null;
  tone: Tone;
};

export type TodayValue = { value: number | null; asOf: string; origin: "live" | "demo"; source: string; comparisonSoFar: number | null };

export type BriefMetric = {
  key: string; label: string; unit: Unit; direction: Direction;
  yesterday: DayComparison;
  today: TodayValue | null;
  trend: Array<number | null>;
};

export type Signal = {
  metric: string; label: string; kind: "change" | "missing"; tone: Tone; severity: number; text: string; change: number | null;
};

export type Brief = {
  today: string; yesterday: string; yesterdayLabel: string;
  metrics: BriefMetric[]; signals: Signal[]; headline: string;
};

const weekdays = ["mandag", "tirsdag", "onsdag", "torsdag", "fredag", "lørdag", "søndag"];

export function shift(date: string, days: number) {
  const value = new Date(date + "T12:00:00Z");
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function weekday(date: string) {
  const day = new Date(date + "T12:00:00Z").getUTCDay();
  return weekdays[(day + 6) % 7];
}

export function dayLabel(date: string) {
  const formatted = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(date + "T12:00:00Z"));
  return `${weekday(date)} ${formatted}`;
}

export function formatValue(value: number | null, unit: Unit) {
  if (value === null || !Number.isFinite(value)) return "—";
  if (unit === "DKK") return new Intl.NumberFormat("da-DK", { style: "currency", currency: "DKK", maximumFractionDigits: value < 100 ? 2 : 0 }).format(value);
  if (unit === "ratio") return new Intl.NumberFormat("da-DK", { style: "percent", maximumFractionDigits: 2 }).format(value);
  if (unit === "multiple") return new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2, minimumFractionDigits: 2 }).format(value) + "×";
  return new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 }).format(value);
}

export function formatChange(change: number) {
  return new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 }).format(Math.abs(change) * 100) + "\u00a0%";
}

export function lowerFirst(value: string) {
  return value.charAt(0).toLocaleLowerCase("da-DK") + value.slice(1);
}

function lookup(series: DailyPoint[]) {
  return new Map(series.map((point) => [point.date, point.value]));
}

/** Tilføjer afledte serier (fx pris pr. ordre) beregnet dag for dag. */
export function withDerived(series: Record<string, DailyPoint[]>, specs = todayMetrics) {
  const result: Record<string, DailyPoint[]> = { ...series };
  for (const spec of specs) {
    if (!spec.derived) continue;
    const numerator = lookup(series[spec.derived.numerator] ?? []);
    const denominator = series[spec.derived.denominator] ?? [];
    result[spec.key] = denominator.map(({ date, value }) => {
      const top = numerator.get(date);
      return { date, value: value !== null && top !== null && top !== undefined && value >= spec.derived!.minDenominator ? top / value : null };
    });
  }
  return result;
}

/** Afledte mål for i dag (fx pris pr. ordre indtil nu) ud fra de live-værdier, der findes. */
export function withDerivedToday(live: Record<string, TodayValue | null>, specs = todayMetrics) {
  const result = { ...live };
  for (const spec of specs) {
    if (!spec.derived || result[spec.key]) continue;
    const top = live[spec.derived.numerator], bottom = live[spec.derived.denominator];
    if (!top || !bottom || top.value === null || bottom.value === null || bottom.value < spec.derived.minDenominator) continue;
    const comparison = top.comparisonSoFar !== null && bottom.comparisonSoFar !== null && bottom.comparisonSoFar >= spec.derived.minDenominator
      ? top.comparisonSoFar / bottom.comparisonSoFar : null;
    result[spec.key] = { value: top.value / bottom.value, comparisonSoFar: comparison, asOf: top.asOf, origin: top.origin, source: `${top.source}/${bottom.source}` };
  }
  return result;
}

function toneFor(direction: Direction, change: number | null): Tone {
  if (change === null || direction === "neutral" || change === 0) return "neutral";
  return (change > 0) === (direction === "up_good") ? "good" : "bad";
}

export function compareDay(series: DailyPoint[], date: string, direction: Direction = "neutral"): DayComparison {
  const values = lookup(series);
  const value = values.get(date) ?? null;
  const prior = [7, 14, 21, 28].map((days) => values.get(shift(date, -days)) ?? null).filter((entry): entry is number => entry !== null);
  const lastWeek = values.get(shift(date, -7)) ?? null;
  const baseline = prior.length >= 2 ? prior.reduce((sum, entry) => sum + entry, 0) / prior.length : null;
  const sd = prior.length >= 3 ? Math.sqrt(prior.reduce((sum, entry) => sum + (entry - baseline!) ** 2, 0) / (prior.length - 1)) : null;
  const relative = (base: number | null) => value !== null && base !== null && base !== 0 ? (value - base) / Math.abs(base) : null;
  const changeVsBaseline = relative(baseline);
  return {
    date, value, lastWeek, baseline, baselineDays: prior.length,
    changeVsLastWeek: relative(lastWeek), changeVsBaseline,
    z: value !== null && baseline !== null && sd ? (value - baseline) / sd : null,
    tone: toneFor(direction, changeVsBaseline),
  };
}

/** Markér kun ændringer, der både er store og usædvanlige for ugedagen. */
export function isNotable(comparison: DayComparison, spec: MetricSpec) {
  const change = comparison.changeVsBaseline;
  if (change === null || comparison.value === null) return false;
  if (!spec.derived && Math.max(Math.abs(comparison.value), Math.abs(comparison.baseline ?? 0)) < spec.minVolume) return false;
  if (Math.abs(change) < 0.15) return false;
  if (comparison.z !== null) return Math.abs(comparison.z) >= 1.5;
  return Math.abs(change) >= 0.25;
}

export function buildBrief(input: {
  today: string;
  series: Record<string, DailyPoint[]>;
  live?: Record<string, TodayValue | null>;
  specs?: MetricSpec[];
}): Brief {
  const specs = input.specs ?? todayMetrics;
  const yesterday = shift(input.today, -1);
  const series = withDerived(input.series, specs);
  const live = withDerivedToday(input.live ?? {}, specs);
  const metrics: BriefMetric[] = [];
  const signals: Signal[] = [];
  for (const spec of specs) {
    const points = series[spec.key];
    if (!points?.some((point) => point.value !== null)) continue;
    const comparison = compareDay(points, yesterday, spec.direction);
    const values = lookup(points);
    metrics.push({
      key: spec.key, label: spec.label, unit: spec.unit, direction: spec.direction, yesterday: comparison,
      today: live[spec.key] ?? null,
      trend: Array.from({ length: 14 }, (_, index) => values.get(shift(yesterday, index - 13)) ?? null),
    });
    if (comparison.value === null && comparison.baseline !== null && !spec.derived) {
      signals.push({ metric: spec.key, label: spec.label, kind: "missing", tone: "bad", severity: 1,
        change: null, text: `Ingen ${lowerFirst(spec.label)} registreret ${dayLabel(yesterday)}, selv om der normalt er tal for ${weekday(yesterday)}e.` });
    } else if (isNotable(comparison, spec)) {
      const change = comparison.changeVsBaseline!;
      signals.push({
        metric: spec.key, label: spec.label, kind: "change", tone: comparison.tone, severity: Math.abs(change), change,
        text: `${spec.label}: ${formatValue(comparison.value, spec.unit)}, ${formatChange(change)} ${change > 0 ? "over" : "under"} en normal ${weekday(yesterday)} (${formatValue(comparison.baseline, spec.unit)}).`,
      });
    }
  }
  const order: Record<Tone, number> = { bad: 0, good: 1, neutral: 2 };
  signals.sort((a, b) => order[a.tone] - order[b.tone] || b.severity - a.severity);
  return { today: input.today, yesterday, yesterdayLabel: dayLabel(yesterday), metrics, signals, headline: headline(metrics, signals, yesterday) };
}

function headline(metrics: BriefMetric[], signals: Signal[], yesterday: string) {
  const find = (key: string) => metrics.find((metric) => metric.key === key && metric.yesterday.value !== null);
  const lead = [find("orders"), find("revenue")].filter((metric): metric is BriefMetric => Boolean(metric));
  const fallback = [find("spend"), find("clicks")].filter((metric): metric is BriefMetric => Boolean(metric));
  const shown = lead.length ? lead : fallback;
  if (!shown.length) return `Der er ingen tal for ${dayLabel(yesterday)} endnu.`;
  const parts = shown.map((metric) => metric.unit === "DKK"
    ? `${formatValue(metric.yesterday.value, metric.unit)} i ${lowerFirst(metric.label)}`
    : `${formatValue(metric.yesterday.value, metric.unit)} ${lowerFirst(metric.label)}`);
  const main = shown[0].yesterday.changeVsBaseline;
  const versus = main === null ? "" : Math.abs(main) < 0.05
    ? ` Det er på niveau med en normal ${weekday(yesterday)}.`
    : ` ${shown[0].label} lå ${formatChange(main)} ${main > 0 ? "over" : "under"} en normal ${weekday(yesterday)}.`;
  const attention = signals.filter((signal) => signal.tone === "bad").length;
  const tail = attention ? ` ${attention} ${attention === 1 ? "ting kræver" : "ting kræver"} opmærksomhed.` : signals.length ? "" : " Ingen usædvanlige udsving.";
  const label = dayLabel(yesterday);
  return `I går (${label}): ${parts.join(" og ")}.${versus}${tail}`;
}

// Budgettempo: forbrug til dato mod planen. Inden for ±10 % kaldes det at følge planen.
export type Pace = { id: string; name: string; ratio: number; spend: number; planned: number; budget: number; projected: number | null; tone: "good" | "bad" | "neutral"; label: string };

function num(value: unknown) {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

export function budgetPace(forecast?: Record<string, unknown> | null): Pace | null {
  if (!forecast) return null;
  const ratio = num(forecast.paceRatio), spend = num(forecast.spend ?? forecast.observedSpend), planned = num(forecast.plannedToDate), budget = num(forecast.budget);
  if (ratio === null || spend === null || planned === null || budget === null) return null;
  const off = ratio - 1;
  const tone = Math.abs(off) <= 0.1 ? "good" : "bad";
  const label = Math.abs(off) <= 0.1 ? "Følger planen" : `${formatChange(off)} ${off > 0 ? "over" : "under"} plan`;
  return { id: typeof forecast.budgetId === "string" ? forecast.budgetId : "", name: typeof forecast.budgetName === "string" && forecast.budgetName ? forecast.budgetName : "Budget", ratio, spend, planned, budget, projected: num(forecast.projectedTotal), tone, label };
}

