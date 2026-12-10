import { afterAll, describe, expect, it } from "vitest";
import { closeDatabase } from "../../src/db/client";
import { readCoverage, readMedia } from "../../src/db/facts";
import { create, get, list, patch } from "../../src/db/store";
import { runGoogleChangeOperation, runPageCheck, runSourceSync, runSourceVerification } from "../../src/server/sources-service";

afterAll(closeDatabase);

describe("source and page worker services with isolated PostgreSQL", () => {
  it("publishes a validated snapshot atomically and retains that snapshot over pagination failure and retry", async () => {
    const range = { from: "2027-07-01", to: "2027-07-10" };
    const row = await create("connection", { name: "Integrationstest Meta", provider: "meta", config: {} });
    const verification = await runSourceVerification(row, "test");
    expect(verification).toMatchObject({ source: "fixture", liveVerified: false });
    const configured = await get("connection", row.id);
    expect(configured).not.toBeNull();
    const good = await runSourceSync(configured!, range, "test");
    expect(good).toMatchObject({ source: "fixture", liveVerified: false });
    if (!("snapshotId" in good) || !good.snapshotId) throw new Error("Fixture mangler snapshot.");
    const stored = await readMedia({ snapshotId: good.snapshotId, source: "meta" });
    expect(stored.length).toBeGreaterThan(0);
    const current = await get("connection", row.id);
    const fail = await patch("connection", row.id, current!.version, { config: { failureFixture: "pagination" } });
    await expect(runSourceSync(fail, range, "test")).rejects.toMatchObject({ code: "incomplete_source", retryable: true });
    const failed = await get("connection", row.id);
    expect(failed).toMatchObject({ data: { snapshotId: good.snapshotId, liveVerified: false, errorCode: "incomplete_source", status: "error" } });
    const coverage = await readCoverage({ source: "meta", snapshotId: good.snapshotId });
    expect(coverage[0]).toMatchObject({ snapshotId: good.snapshotId, lastErrorCode: "incomplete_source" });
    expect(await readMedia({ snapshotId: good.snapshotId, source: "meta" })).toStrictEqual(stored);
    const recovered = await patch("connection", row.id, failed!.version, { config: {} });
    await expect(runSourceSync(recovered, range, "test")).resolves.toMatchObject({ source: "fixture", liveVerified: false, media: stored.length });
    expect(await get("connection", row.id)).toMatchObject({ data: { errorCode: null, lastSuccess: expect.any(String) } });
  });

  it("requires versioned approval for a staged local Ads change and replays a prepared preview", async () => {
    const connection = await create("connection", { name: "Integrationstest Ads", provider: "google_ads", config: {} });
    const actor = "integration-test-owner";
    const body = { change: { kind: "budget", accountId: "0000000001", campaignId: "25", amount: "112.60" } };
    const prepared = await runGoogleChangeOperation("preview", connection, body, "test", actor);
    expect(prepared).toMatchObject({ data: { state: "prepared", fixture: true } });
    const approval = { id: prepared.id, version: prepared.version, digest: prepared.data.digest, acknowledge: true };
    const valid = await runGoogleChangeOperation("validate", connection, approval, "test", actor);
    expect(valid).toMatchObject({ data: { state: "validated", receipt: { fixture: true } } });
    await expect(runGoogleChangeOperation("activate", connection, approval, "test", actor))
      .rejects.toMatchObject({ code: "version_conflict" });
    const updated = await runGoogleChangeOperation("activate", connection, { ...approval, version: valid.version }, "test", actor);
    expect(updated).toMatchObject({ data: { state: "target_state_observed", approval: { actorId: actor }, receipt: { fixture: true } } });
  });

  it("persists separate HTTP, inspection and render observations without modifying publication", async () => {
    const plan = await create("seo_plan", {
      name: "Forsinket sæsonside", url: "https://www.akvarium.example/vinter", campaignStart: "2027-02-01",
      plannedDate: "2027-01-11", channels: ["organic"], verified: false,
    });
    await expect(runPageCheck(plan, "test", "http")).resolves.toMatchObject({
      step: "http", source: "fixture", observation: { httpStatus: 200, htmlReadable: true, noindex: true },
    });
    await expect(runPageCheck(plan, "test", "inspect")).resolves.toMatchObject({
      step: "inspect", source: "fixture", observation: { inspectionResult: { indexStatusResult: { verdict: "FAIL" } } },
    });
    await expect(runPageCheck(plan, "test", "rendered")).resolves.toMatchObject({
      step: "rendered", source: "fixture", observation: { lab: { rendered: true }, field: null },
    });
    const contents = await get("seo_plan", plan.id);
    expect(contents).toMatchObject({
      data: { verified: false, latestCheck: { httpStatus: 200 }, latestInspection: { url: plan.data.url }, latestRender: { lab: { rendered: true } } },
    });
    expect(contents?.data.publishedDate).toBeUndefined();
    expect(await list("page_check", { filters: { planId: plan.id } })).toHaveLength(3);
  });
});
