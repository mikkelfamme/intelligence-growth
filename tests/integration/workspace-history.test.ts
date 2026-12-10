import assert from "node:assert/strict";
import { afterAll, describe, expect, it, vi } from "vitest";
import { closeDatabase } from "../../src/db/client";
import { create, get, type RecordData } from "../../src/db/store";
import { dateCount, type SourceRange } from "../../src/integrations/source-contract";
import { AppError } from "../../src/server/contracts";
import { pauseWorkspaceHistory, readWorkspaceHistory, resumeWorkspaceHistory, runWorkspaceHistoryStep, startWorkspaceHistory } from "../../src/server/workspace-history";

afterAll(closeDatabase);

async function bigQueryConnection() {
  return (await create("connection", { provider: "bigquery", name: "BigQuery", workspaceLive: true, config: { activated: true } })).id;
}

async function persistedState(recordId: string) {
  const state = readWorkspaceHistory((await get("connection", recordId)) ?? undefined);
  assert.ok(state);
  return state;
}

async function stepInput(recordId: string) {
  const { id, step } = await persistedState(recordId);
  return { recordId, historyId: id, step };
}

describe("persistent BigQuery history", () => {
  it.each([
    { from: "2026-08-27", to: "2026-11-26" },
    { from: "2026-01-01", to: "2026-12-03" },
  ])("imports $from through $to without overlaps and continues after reconnect", async range => {
    const recordId = await bigQueryConnection();
    const initial = await startWorkspaceHistory(recordId, "selected", range);
    const repeated = await startWorkspaceHistory(recordId, "selected", range);
    expect(repeated?.id).toBe(initial?.id);
    const requests: SourceRange[] = [];
    const handlers = { discover: vi.fn(async () => ({})), sync: vi.fn(async (_row, slice: SourceRange) => { requests.push(slice); }) };
    const first = await stepInput(recordId);
    await runWorkspaceHistoryStep(first, handlers);
    await closeDatabase();
    expect((await persistedState(recordId)).completedDays).toBe(14);
    expect(await runWorkspaceHistoryStep(first, handlers)).toEqual({ status: "skipped" });
    for (let index = 1; index < Math.ceil(dateCount(range) / 14); index += 1) {
      await runWorkspaceHistoryStep(await stepInput(recordId), handlers);
    }
    expect(await persistedState(recordId)).toMatchObject({ status: "complete", from: range.from, to: range.to, completedDays: dateCount(range) });
    expect(requests[0].to).toBe(range.to);
    expect(requests.at(-1)?.from).toBe(range.from);
    const dates = requests.flatMap(slice => Array.from({ length: dateCount(slice) }, (_, index) => Date.parse(slice.from) + index * 86_400_000));
    expect(new Set(dates).size).toBe(dateCount(range));
    expect(dates).toHaveLength(dateCount(range));
    expect(handlers.discover).not.toHaveBeenCalled();
  });

  it("uses real bounds for all history and calls sources only in their available periods", async () => {
    const recordId = await bigQueryConnection();
    await startWorkspaceHistory(recordId, "all", { from: "2026-11-03", to: "2026-12-03" });
    const handlers = {
      discover: vi.fn(async () => ({
        google: { from: "2024-08-25", to: "2026-12-02", status: "available" as const },
        ga4: { from: "2026-11-21", to: "2026-12-02", status: "available" as const },
        bing: { from: null, to: null, status: "missing_access" as const },
      })),
      sync: vi.fn<(row: RecordData, range: SourceRange, tables?: string[]) => Promise<void>>(async () => undefined),
    };
    await runWorkspaceHistoryStep(await stepInput(recordId), handlers);
    expect(await persistedState(recordId)).toMatchObject({ status: "queued", from: "2024-08-25", to: "2026-12-02" });
    await runWorkspaceHistoryStep(await stepInput(recordId), handlers);
    await runWorkspaceHistoryStep(await stepInput(recordId), handlers);
    expect(handlers.sync.mock.calls.map(args => args[2]?.toSorted())).toEqual([["ga4", "google"], ["google"]]);
    expect(handlers.discover).toHaveBeenCalledTimes(1);
  });

  it("waits until the next Danish day after quota, and preserves the cursor through pause and resume", async () => {
    const recordId = await bigQueryConnection();
    await startWorkspaceHistory(recordId, "selected", { from: "2026-11-01", to: "2026-12-03" });
    const now = () => new Date("2026-12-03T08:30:00Z");
    const handlers = { discover: vi.fn(async () => ({})), sync: vi.fn(async () => undefined) };
    await runWorkspaceHistoryStep(await stepInput(recordId), handlers, undefined, now);
    handlers.sync.mockRejectedValueOnce(new AppError("cost_limit", "Forbrugsloftet er nået.", 429));
    await runWorkspaceHistoryStep(await stepInput(recordId), handlers, undefined, now);
    const waiting = await persistedState(recordId);
    expect(waiting).toMatchObject({ status: "waiting", completedDays: 14, nextTo: "2026-11-19", nextAttemptAt: "2026-12-03T23:00:00Z" });
    expect(await runWorkspaceHistoryStep(await stepInput(recordId), handlers, undefined, now)).toEqual({ status: "skipped" });
    await pauseWorkspaceHistory(recordId);
    expect((await persistedState(recordId)).status).toBe("paused");
    await resumeWorkspaceHistory(recordId);
    await runWorkspaceHistoryStep(await stepInput(recordId), handlers, undefined, () => new Date("2026-12-04T08:00:00Z"));
    expect(await persistedState(recordId)).toMatchObject({ status: "queued", completedDays: 28, nextTo: "2026-11-05" });
  });
});
