import { describe, expect, it } from "vitest";
import { alertFromSetting, evaluateAlerts, standardAlerts, type AlertRule } from "../../src/domain/alerts";
import { digestSections, digestText } from "../../src/domain/digest";
import type { BriefMetric } from "../../src/domain/today";

function metric(key: string, label: string, unit: BriefMetric["unit"], yesterday: Partial<BriefMetric["yesterday"]>, today: BriefMetric["today"] = null): BriefMetric {
  return {
    key, label, unit, direction: "up_good", today, trend: [],
    yesterday: { date: "2026-11-23", value: 100, lastWeek: 100, baseline: 100, baselineDays: 4, changeVsLastWeek: 0, changeVsBaseline: 0, z: 0, tone: "neutral", ...yesterday },
  };
}

const metrics = [
  metric("orders", "Ordrer", "count", { value: 60, changeVsBaseline: -0.4, changeVsLastWeek: -0.1 }),
  metric("cpa", "Medieforbrug pr. ordre", "DKK", { value: 150, changeVsBaseline: 0.1 }),
  metric("spend", "Medieforbrug", "DKK", { value: 9000 }, { value: 3000, comparisonSoFar: 2000, asOf: "2026-11-24T09:00:00Z", origin: "demo", source: "demo" }),
];

describe("alarmer", () => {
  it("bruger standardalarmerne, når der ikke er egne", () => {
    const result = evaluateAlerts(metrics, []);
    expect(result.usingStandard).toBe(true);
    expect(result.checked).toBe(standardAlerts.length);
    expect(result.triggered.map((alert) => alert.id)).toEqual(["standard-orders", "standard-spend-today"]);
    expect(result.triggered[0].text).toMatch(/Ordrer i går lå 40\s%\sunder normalen for ugedagen \(grænse 25 %\)/);
    expect(result.triggered[1].text).toMatch(/i dag indtil nu lå 50\s%\sover i går til samme tid/);
  });

  it("erstatter standardalarmerne med egne og sorterer kritiske først", () => {
    const own: AlertRule[] = [
      { id: "a", name: "Under 80 ordrer", metric: "orders", basis: "value", condition: "below", threshold: 80, severity: "attention", active: true },
      { id: "b", name: "Ordrer faldet mod sidste uge", metric: "orders", basis: "last_week", condition: "below", threshold: 5, severity: "critical", active: true },
      { id: "c", name: "Slået fra", metric: "orders", basis: "value", condition: "below", threshold: 1000, severity: "critical", active: false },
    ];
    const result = evaluateAlerts(metrics, own);
    expect(result.usingStandard).toBe(false);
    expect(result.triggered.map((alert) => alert.id)).toEqual(["b", "a"]);
    expect(result.triggered[1].text).toBe("Ordrer i går var 60, under grænsen på 80.");
  });

  it("melder alarmer uden data som ikke vurderet i stedet for at udløse dem", () => {
    const result = evaluateAlerts([metric("orders", "Ordrer", "count", { changeVsBaseline: null })], [
      { id: "x", name: "Ordrer", metric: "orders", basis: "normal", condition: "below", threshold: 10, severity: "info", active: true },
      { id: "y", name: "Klik", metric: "clicks", basis: "normal", condition: "below", threshold: 10, severity: "info", active: true },
    ]);
    expect(result.triggered).toEqual([]);
    expect(result.unavailable).toEqual(["Ordrer", "Klik"]);
  });

  it("læser gemte indstillinger og afviser ugyldige", () => {
    expect(alertFromSetting("1", { kind: "alert", metric: "revenue", basis: "normal", condition: "below", threshold: 20 }))
      .toMatchObject({ id: "1", name: "Omsætning under 20 %", severity: "attention", active: true });
    expect(alertFromSetting("2", { metric: "ukendt", basis: "normal", condition: "below", threshold: 20 })).toBeNull();
    expect(alertFromSetting("3", { metric: "orders", basis: "normal", condition: "sideways", threshold: 20 })).toBeNull();
    expect(alertFromSetting("4", { metric: "orders", basis: "value", condition: "below", threshold: -1 })).toBeNull();
  });
});

describe("dagsopsummering", () => {
  const alerts = evaluateAlerts(metrics, []).triggered;
  const input = {
    headline: "I går (mandag 23. nov.): 60 ordrer.", asOf: "2026-11-24T08:00:00Z", demo: true, alerts,
    signals: [
      { metric: "orders", label: "Ordrer", kind: "change" as const, tone: "bad" as const, severity: 2, text: "Ordrer lå 40 % under normalen.", change: -0.4 },
      { metric: "clicks", label: "Klik", kind: "change" as const, tone: "good" as const, severity: 1, text: "Klik lå 30 % over normalen.", change: 0.3 },
    ],
    todo: [{ text: "Tjek GA4", detail: "Forsinket" }], trustSummary: "Alle 4 kilder er opdateret", live: { status: "demo" },
  };

  it("samler alarmer, ændringer, opgaver og datagrundlag uden at gentage samme nøgletal", () => {
    const sections = digestSections(input);
    expect(sections.map((section) => section.title)).toEqual(["Kort fortalt", "Alarmer", "Det har ændret sig", "Det skal du gøre", "Datagrundlag"]);
    expect(sections[2].lines).toEqual(["Klik lå 30 % over normalen."]);
  });

  it("mærker demodata tydeligt i teksten", () => {
    const text = digestText(input);
    expect(text.split("\n")[0]).toMatch(/^Dagsopsummering, tirsdag 24\. november .*DEMODATA/);
    expect(text).toContain("• Tjek GA4. Forsinket");
  });
});
