import { describe, expect, it } from "vitest";
import { budgetPace, buildBrief, compareDay, dayLabel, formatValue, isNotable, shift, todayMetrics, weekday, withDerived, type DailyPoint } from "../../src/domain/today";

// Fem uger op til tirsdag 24. november 2026. Tirsdage ligger på 100, andre dage på 80.
function series(yesterdayValue: number | null, base = 100, other = 80): DailyPoint[] {
  const points: DailyPoint[] = [];
  for (let offset = -35; offset <= -1; offset += 1) {
    const date = shift("2026-11-25", offset);
    points.push({ date, value: date === "2026-11-24" ? yesterdayValue : weekday(date) === "tirsdag" ? base + (offset % 3) : other });
  }
  return points;
}

describe("dato og format", () => {
  it("kender ugedage og danske etiketter", () => {
    expect(weekday("2026-11-24")).toBe("tirsdag");
    expect(dayLabel("2026-11-24")).toBe("tirsdag 24. nov.");
    expect(shift("2026-03-29", -1)).toBe("2026-03-28");
    expect(formatValue(1234.5, "count")).toBe("1.235");
    expect(formatValue(0.0312, "ratio").replace(/\s/g, " ")).toBe("3,12 %");
    expect(formatValue(4.5, "multiple")).toBe("4,50×");
    expect(formatValue(null, "DKK")).toBe("—");
  });
});

describe("sammenligning med samme ugedag", () => {
  it("bruger op til fire foregående samme ugedage som normalniveau", () => {
    const result = compareDay(series(150), "2026-11-24", "up_good");
    expect(result.baselineDays).toBe(4);
    expect(result.baseline).toBeGreaterThan(97);
    expect(result.baseline).toBeLessThan(102);
    expect(result.changeVsBaseline).toBeCloseTo(0.5, 1);
    expect(result.tone).toBe("good");
    expect(result.z).toBeGreaterThan(1.5);
  });

  it("vender tonen for mål, hvor lavere er bedre", () => {
    expect(compareDay(series(150), "2026-11-24", "down_good").tone).toBe("bad");
    expect(compareDay(series(150), "2026-11-24", "neutral").tone).toBe("neutral");
  });

  it("markerer ikke små eller normale udsving", () => {
    const spec = todayMetrics.find((metric) => metric.key === "orders")!;
    expect(isNotable(compareDay(series(105), "2026-11-24"), spec)).toBe(false);
    expect(isNotable(compareDay(series(15, 10, 8), "2026-11-24"), spec)).toBe(false);
    expect(isNotable(compareDay(series(60), "2026-11-24"), spec)).toBe(true);
  });

  it("kræver mindst to sammenlignelige dage", () => {
    const short = series(150).filter((point) => point.date >= "2026-11-11");
    expect(compareDay(short, "2026-11-24").baseline).toBeNull();
  });
});

describe("afledte mål", () => {
  it("beregner pris pr. ordre dag for dag og udelader små nævnere", () => {
    const derived = withDerived({
      spend: [{ date: "2026-11-23", value: 1000 }, { date: "2026-11-24", value: 500 }],
      orders: [{ date: "2026-11-23", value: 50 }, { date: "2026-11-24", value: 4 }],
    });
    expect(derived.cpa).toEqual([{ date: "2026-11-23", value: 20 }, { date: "2026-11-24", value: null }]);
  });
});

describe("dagsbrief", () => {
  it("skriver en overskrift og sorterer dårlige signaler først", () => {
    const brief = buildBrief({ today: "2026-11-25", series: { orders: series(60), clicks: series(300, 100, 80), revenue: series(6000, 10000, 8000) } });
    expect(brief.yesterdayLabel).toBe("tirsdag 24. nov.");
    expect(brief.signals[0]).toMatchObject({ tone: "bad" });
    expect(brief.signals.find((signal) => signal.metric === "clicks")).toMatchObject({ tone: "good", kind: "change" });
    expect(brief.headline).toMatch(/^I går \(tirsdag 24\. nov\.\): 60 ordrer og 6\.000\skr\. i omsætning\. Ordrer lå \d+\s% under en normal tirsdag\./);
    expect(brief.headline).toMatch(/2 ting kræver opmærksomhed\.$/);
    expect(brief.metrics.find((metric) => metric.key === "orders")!.trend).toHaveLength(14);
  });

  it("melder manglende tal, når ugedagen normalt har data", () => {
    const brief = buildBrief({ today: "2026-11-25", series: { orders: series(null) } });
    expect(brief.signals[0]).toMatchObject({ kind: "missing", tone: "bad" });
  });

  it("siger det, når der ikke er tal", () => {
    expect(buildBrief({ today: "2026-11-25", series: {} }).headline).toBe("Der er ingen tal for tirsdag 24. nov. endnu.");
  });

  it("siger det, når alt er normalt", () => {
    const brief = buildBrief({ today: "2026-11-25", series: { orders: series(101) } });
    expect(brief.signals).toEqual([]);
    expect(brief.headline).toMatch(/på niveau med en normal tirsdag\. Ingen usædvanlige udsving\.$/);
  });

  it("viser dagens livetal ved siden af i går", () => {
    const live = { orders: { value: 42, asOf: "2026-11-25T10:00:00Z", origin: "demo" as const, source: "demo", comparisonSoFar: 38 } };
    const brief = buildBrief({ today: "2026-11-25", series: { orders: series(100) }, live });
    expect(brief.metrics[0].today).toMatchObject({ value: 42, comparisonSoFar: 38 });
  });

  it("beregner afledte mål for i dag, når tæller og nævner findes", () => {
    const value = (amount: number, soFar: number) => ({ value: amount, asOf: "2026-11-25T10:00:00Z", origin: "live" as const, source: "x", comparisonSoFar: soFar });
    const brief = buildBrief({ today: "2026-11-25", series: { orders: series(100), spend: series(5000, 5000, 4000) }, live: { orders: value(20, 25), spend: value(600, 500) } });
    expect(brief.metrics.find((metric) => metric.key === "cpa")!.today).toMatchObject({ value: 30, comparisonSoFar: 20 });
  });
});

describe("budgettempo", () => {
  it("følger planen inden for 10 % og melder ellers afvigelsen", () => {
    expect(budgetPace({ paceRatio: "1.05", spend: "105", plannedToDate: "100", budget: "300", budgetName: "Vinter" })).toMatchObject({ tone: "good", label: "Følger planen", name: "Vinter" });
    const over = budgetPace({ paceRatio: 1.3, spend: 130, plannedToDate: 100, budget: 300, projectedTotal: "390" });
    expect(over).toMatchObject({ tone: "bad", projected: 390, name: "Budget" });
    expect(over!.label.replace(/\s/g, " ")).toBe("30 % over plan");
    expect(budgetPace({ paceRatio: null })).toBeNull();
    expect(budgetPace(null)).toBeNull();
  });
});
