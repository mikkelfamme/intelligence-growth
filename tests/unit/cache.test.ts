import { describe, expect, it } from "vitest";
import { cached, clearCache, Timing } from "../../src/data/cache";

describe("cache", () => {
  it("genbruger værdien indtil udløb og deler samtidige kald", async () => {
    clearCache();
    let calls = 0;
    let now = 1000;
    const load = async () => { calls += 1; return calls; };
    const [a, b] = await Promise.all([cached("k", 100, load, () => now), cached("k", 100, load, () => now)]);
    expect([a.value, b.value, calls]).toEqual([1, 1, 1]);
    expect((await cached("k", 100, load, () => now)).hit).toBe(true);
    now = 1200;
    expect((await cached("k", 100, load, () => now)).value).toBe(2);
  });

  it("gemmer ikke fejl", async () => {
    clearCache();
    await expect(cached("f", 100, async () => { throw new Error("nej"); })).rejects.toThrow("nej");
    expect((await cached("f", 100, async () => 3)).value).toBe(3);
  });

  it("skriver Server-Timing", async () => {
    const timing = new Timing();
    await timing.measure("history", async () => 1, () => "cache");
    expect(timing.header()).toMatch(/^history;dur=\d+\.\d;desc="cache"$/);
    expect(Object.keys(timing.summary)).toEqual(["history"]);
  });
});
