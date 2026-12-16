import { beforeEach, describe, expect, it } from "vitest";
import { nextDailyRun, resetWorkerJobCache, workerJobStatus } from "../../src/server/job-runner";

const env = { APP_RUNNER: "cloud-run-job", WORKER_JOB: "demo-worker", WORKER_JOB_REGION: "europe-west1", WORKER_JOB_PROJECT: "demo-project" };
const now = () => Date.parse("2026-12-16T12:00:00Z");
const deps = (fetch: typeof globalThis.fetch) => ({ env, now, fetch, accessToken: async () => "token", timeZone: "Europe/Copenhagen" });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("nextDailyRun", () => {
  it("giver næste dag, når dagens tidspunkt er passeret", () => {
    expect(nextDailyRun(now(), "09:00", "Europe/Copenhagen")).toBe("2026-12-17T08:00:00Z");
  });
  it("giver samme dag, når tidspunktet ikke er nået", () => {
    expect(nextDailyRun(Date.parse("2026-12-16T06:00:00Z"), "09:00", "Europe/Copenhagen")).toBe("2026-12-16T08:00:00Z");
  });
  it("afviser et ugyldigt tidspunkt", () => {
    expect(nextDailyRun(now(), "25:00")).toBeNull();
  });
});

describe("workerJobStatus", () => {
  beforeEach(() => resetWorkerJobCache());

  it("returnerer null uden Cloud Run Job", async () => {
    expect(await workerJobStatus({ env: {} })).toBeNull();
  });

  it("viser seneste kørsel og exitkode", async () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("/jobs/demo-worker")) return json({ latestCreatedExecution: {
        name: "projects/demo-project/locations/europe-west1/jobs/demo-worker/executions/demo-worker-abc12",
        createTime: "2026-12-16T08:00:19Z", completionTime: "2026-12-16T08:01:13Z", completionStatus: "EXECUTION_FAILED",
      } });
      return json({ tasks: [{ lastAttemptResult: { exitCode: 1 } }] });
    }) as unknown as typeof globalThis.fetch;
    const info = await workerJobStatus(deps(fetch));
    expect(info).toMatchObject({ detail: "full", state: "failed", exitCode: 1, lastRunAt: "2026-12-16T08:00:19Z", nextRunAt: "2026-12-17T08:00:00Z" });
    expect(urls[1]).toContain("/executions/demo-worker-abc12/tasks");
  });

  it("sætter exit 0 ved en vellykket kørsel uden exitkode", async () => {
    const fetch = (async (url: string) => url.endsWith("/jobs/demo-worker")
      ? json({ latestCreatedExecution: { name: "projects/p/locations/europe-west1/jobs/demo-worker/executions/demo-worker-x1", createTime: "2026-12-16T08:00:00Z", completionTime: "2026-12-16T08:05:00Z", completionStatus: "EXECUTION_SUCCEEDED" } })
      : json({ tasks: [{ lastAttemptResult: {} }] })) as unknown as typeof globalThis.fetch;
    expect(await workerJobStatus(deps(fetch))).toMatchObject({ state: "succeeded", exitCode: 0 });
  });

  it("viser kun planen uden tilladelse", async () => {
    const fetch = (async () => json({ error: { code: 403 } }, 403)) as unknown as typeof globalThis.fetch;
    expect(await workerJobStatus(deps(fetch))).toMatchObject({ detail: "limited", state: "unknown", nextRunAt: "2026-12-17T08:00:00Z" });
  });

  it("kaster ikke ved netværksfejl", async () => {
    const fetch = (async () => { throw new Error("offline"); }) as unknown as typeof globalThis.fetch;
    expect(await workerJobStatus(deps(fetch))).toMatchObject({ detail: "limited" });
  });
});
