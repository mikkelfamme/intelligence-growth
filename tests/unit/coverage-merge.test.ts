import { describe, expect, it } from "vitest";
import { mergeCoverage } from "../../src/server/once-plan";

describe("mergeCoverage", () => {
  it("flytter ikke 'til og med' tilbage, når en ældre historikbid hentes", () => {
    const merged = mergeCoverage({ coveredFrom: "2026-11-15", coveredTo: "2026-12-15" }, { coveredFrom: "2025-11-11", coveredTo: "2025-12-08" });
    expect(merged).toEqual({ coveredFrom: "2025-11-11", coveredTo: "2026-12-15" });
  });

  it("retter en dato, der allerede er flyttet tilbage, ved næste daglige hentning", () => {
    const merged = mergeCoverage({ coveredFrom: "2025-11-11", coveredTo: "2025-12-08" }, { coveredFrom: "2026-12-13", coveredTo: "2026-12-15" });
    expect(merged).toEqual({ coveredFrom: "2025-11-11", coveredTo: "2026-12-15" });
  });

  it("bruger den nye dækning, når der ikke er nogen i forvejen", () => {
    expect(mergeCoverage({}, { coveredFrom: "2026-12-01", coveredTo: "2026-12-15" })).toEqual({ coveredFrom: "2026-12-01", coveredTo: "2026-12-15" });
  });

  it("bevarer den gamle dækning, når hentningen ikke gav nogen", () => {
    expect(mergeCoverage({ coveredFrom: "2026-12-01", coveredTo: "2026-12-15" }, { coveredFrom: null, coveredTo: null })).toEqual({ coveredFrom: "2026-12-01", coveredTo: "2026-12-15" });
    expect(mergeCoverage({}, {})).toEqual({ coveredFrom: null, coveredTo: null });
  });

  it("ignorerer ugyldige datoer", () => {
    expect(mergeCoverage({ coveredTo: "ikke en dato" }, { coveredTo: "2026-12-15" })).toEqual({ coveredFrom: null, coveredTo: "2026-12-15" });
  });
});
