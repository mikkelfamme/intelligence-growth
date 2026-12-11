import { describe, expect, it } from "vitest";
import { dataTrust, daysBetween, initials, sourceFreshness } from "../../src/domain/data-trust";

const connection = (id: string, data: Record<string, unknown>) => ({ id, data, archivedAt: null });

describe("datafriskhed pr. kilde", () => {
  it("bruger kildens normale forsinkelse", () => {
    expect(sourceFreshness(connection("ga4", { provider: "ga4", coveredTo: "2026-11-22", source: "provider" }), "2026-11-24", "production"))
      .toMatchObject({ state: "fresh", lagDays: 2, expectedLagDays: 2, origin: "live" });
    expect(sourceFreshness(connection("ads", { provider: "google_ads", coveredTo: "2026-11-22", source: "provider" }), "2026-11-24", "production"))
      .toMatchObject({ state: "delayed", lagDays: 2, note: "1 dag mere end normalt" });
    expect(sourceFreshness(connection("meta", { provider: "meta", coveredTo: "2026-11-18", source: "provider" }), "2026-11-24", "production"))
      .toMatchObject({ state: "stale", note: "6 dage gammel" });
  });

  it("melder fejl og manglende opsætning særskilt", () => {
    expect(sourceFreshness(connection("gsc", { provider: "search_console", status: "not_configured" }), "2026-11-24", "production").state).toBe("not_configured");
    expect(sourceFreshness(connection("tickets", { provider: "tickets", status: "configured" }), "2026-11-24", "production"))
      .toMatchObject({ state: "not_configured", note: "Konfigureret uden registreret datodækning" });
    expect(sourceFreshness(connection("ga4", { provider: "ga4", status: "stale" }), "2026-11-24", "production").state).toBe("stale");
    expect(sourceFreshness(connection("meta", { provider: "meta", status: "missing_permission", coveredTo: "2026-11-23" }), "2026-11-24", "production"))
      .toMatchObject({ state: "error", note: "Mangler tilladelse" });
  });

  it("melder delvis dækning, selv når datoen er frisk", () => {
    expect(sourceFreshness(connection("ads", { provider: "google_ads", status: "partial", coveredTo: "2026-11-23" }), "2026-11-24", "production"))
      .toMatchObject({ state: "partial", note: "Delvis dækning i perioden" });
    const trust = dataTrust([connection("ads", { name: "Google Ads", provider: "google_ads", status: "partial", coveredTo: "2026-11-23" })], { today: "2026-11-24", mode: "demo" });
    expect(trust.summary).toBe("Delvis dækning: Google Ads");
  });

  it("kalder aldrig fixtures for livedata", () => {
    expect(sourceFreshness(connection("ads", { provider: "google_ads", coveredTo: "2026-11-23", source: "fixture" }), "2026-11-24", "production").origin).toBe("fixture");
    expect(sourceFreshness(connection("ads", { provider: "google_ads", coveredTo: "2026-11-23", source: "provider" }), "2026-11-24", "demo").origin).toBe("demo");
  });
});

describe("samlet datatillid", () => {
  const connections = [
    connection("ads", { name: "Google Ads", provider: "google_ads", coveredTo: "2026-11-23", source: "provider" }),
    connection("meta", { name: "Meta Ads", provider: "meta", coveredTo: "2026-11-21", source: "provider" }),
    connection("gsc", { name: "Search Console", provider: "search_console", status: "not_configured" }),
  ];

  it("sorterer de værste kilder først og opsummerer", () => {
    const trust = dataTrust(connections, { today: "2026-11-24", mode: "production" });
    expect(trust.mode).toBe("live");
    expect(trust.state).toBe("delayed");
    expect(trust.sources[0].label).toBe("Meta Ads");
    expect(trust.attention.map((source) => source.label)).toEqual(["Meta Ads"]);
    expect(trust.summary).toBe("Forsinket: Meta Ads");
    expect(trust.oldestCoveredTo).toBe("2026-11-21");
  });

  it("markerer demo uanset kildernes egne felter", () => {
    expect(dataTrust(connections, { today: "2026-11-24", mode: "demo" }).mode).toBe("demo");
  });

  it("viser blandet tilstand, når live og fixtures blandes", () => {
    const mixed = [...connections, connection("tickets", { provider: "tickets", coveredTo: "2026-11-23", source: "fixture" })];
    expect(dataTrust(mixed, { today: "2026-11-24", mode: "production" }).mode).toBe("mixed");
  });

  it("håndterer ingen opsatte kilder", () => {
    const trust = dataTrust([connections[2]], { today: "2026-11-24", mode: "production" });
    expect(trust).toMatchObject({ mode: "none", state: "not_configured", summary: "Ingen datakilder er sat op" });
  });

  it("udelader arkiverede og valgte kilder", () => {
    const archived = { ...connections[1], archivedAt: "2026-11-01T00:00:00Z" };
    expect(dataTrust([connections[0], archived], { today: "2026-11-24", mode: "production" }).state).toBe("fresh");
    expect(dataTrust(connections, { today: "2026-11-24", mode: "production", ignore: ["meta"] }).summary).toBe("Kilden er opdateret");
  });
});

describe("hjælpere", () => {
  it("tæller kalenderdage og laver initialer", () => {
    expect(daysBetween("2026-03-28", "2026-03-30")).toBe(2);
    expect(daysBetween("x", "2026-03-30")).toBeNull();
    expect(initials("Ane Akvarist")).toBe("AA");
    expect(initials("marketing")).toBe("MA");
    expect(initials("")).toBe("?");
  });
});
