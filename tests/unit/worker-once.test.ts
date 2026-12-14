import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeSynced, nextOnceSync, onceExitCode, onceSyncKey, queueDrained, type SyncedState } from "../../src/server/once-plan";
import { resetRunnerState, triggerJobRunner } from "../../src/server/job-runner";
import { cancellationAllowed, formatQueueReport, parseQueueArgs } from "../../src/server/queue-report";

// 14.12.2026 er en mandag.
const base = { today: "2026-12-14", weekday: 1, events: false, initialDays: 400, chunkDays: 31 };

describe("once-tilstandens planlægning", () => {
  it("starter den første fulde synkronisering med den nyeste bid", () => {
    expect(nextOnceSync({ ...base, synced: {} })).toEqual({ from: "2026-11-13", to: "2026-12-13" });
  });

  it("henter derefter historikken bagud i bidder og stopper ved startdatoen", () => {
    expect(nextOnceSync({ ...base, synced: { syncedFrom: "2026-11-13", syncedTo: "2026-12-13", refreshedOn: "2026-12-14" } }))
      .toEqual({ from: "2026-10-13", to: "2026-11-12" });
    expect(nextOnceSync({ ...base, synced: { syncedFrom: "2025-11-09", syncedTo: "2026-12-13", refreshedOn: "2026-12-14" } })).toBeNull();
  });

  it("henter hele den manglende historik én gang og intet ved gentagne kørsler samme dag", () => {
    let synced: SyncedState = {};
    const jobs: { from: string; to: string }[] = [];
    for (let guard = 0; guard < 50; guard++) {
      const range = nextOnceSync({ ...base, synced });
      if (!range) break;
      jobs.push(range);
      synced = { ...mergeSynced(synced, range), refreshedOn: range.to === "2026-12-13" ? "2026-12-14" : synced.refreshedOn };
    }
    expect(jobs).toHaveLength(13);
    expect(synced).toMatchObject({ syncedFrom: "2025-11-09", syncedTo: "2026-12-13" });
    expect(new Set(jobs.map(job => onceSyncKey("kilde", job))).size).toBe(jobs.length);
    const days = jobs.reduce((sum, job) => sum + (Date.parse(job.to) - Date.parse(job.from)) / 86_400_000 + 1, 0);
    expect(days).toBe(400);
    expect(nextOnceSync({ ...base, synced })).toBeNull();
    // Næste dag: kun tilbageblikket på tre dage, derefter intet.
    const tomorrow = { ...base, today: "2026-12-15", weekday: 2 };
    const tail = nextOnceSync({ ...tomorrow, synced })!;
    expect(tail).toEqual({ from: "2026-12-12", to: "2026-12-14" });
    synced = { ...mergeSynced(synced, tail), refreshedOn: "2026-12-15" };
    expect(nextOnceSync({ ...tomorrow, synced })).toBeNull();
  });

  it("lukker et hul fremad fra sidste hentede dag", () => {
    expect(nextOnceSync({ ...base, synced: { syncedFrom: "2025-11-09", syncedTo: "2026-09-30", refreshedOn: "2026-10-01" } }))
      .toEqual({ from: "2026-10-01", to: "2026-10-31" });
  });

  it("henter tilbageblikket én gang om dagen, om søndagen 14 dage", () => {
    const synced = { syncedFrom: "2025-01-01", syncedTo: "2026-12-13", refreshedOn: "2026-12-13" };
    expect(nextOnceSync({ ...base, synced })).toEqual({ from: "2026-12-11", to: "2026-12-13" });
    expect(nextOnceSync({ ...base, today: "2026-12-13", weekday: 7, synced: { ...synced, syncedTo: "2026-12-12", refreshedOn: "2026-12-12" } }))
      .toEqual({ from: "2026-11-29", to: "2026-12-12" });
    expect(nextOnceSync({ ...base, lookbackDays: 7, synced })).toEqual({ from: "2026-12-07", to: "2026-12-13" });
  });

  it("henter hændelser én gang pr. kørsel op til i dag", () => {
    expect(nextOnceSync({ ...base, events: true, synced: {} })).toEqual({ from: "2026-12-13", to: "2026-12-14", incremental: true });
  });

  it("lader en manuel hentning langt tilbage være uden for den sammenhængende periode", () => {
    const synced = { syncedFrom: "2026-11-01", syncedTo: "2026-12-13" };
    expect(mergeSynced(synced, { from: "2025-01-01", to: "2025-01-31" })).toEqual(synced);
    expect(mergeSynced(synced, { from: "2026-10-01", to: "2026-10-31" })).toEqual({ syncedFrom: "2026-10-01", syncedTo: "2026-12-13" });
    expect(mergeSynced({}, { from: "2026-12-01", to: "2026-12-13" })).toEqual({ syncedFrom: "2026-12-01", syncedTo: "2026-12-13" });
  });

  it("afslutter med 0, 1 eller 2", () => {
    expect(onceExitCode({ failed: 0, timedOut: false })).toBe(0);
    expect(onceExitCode({ failed: 1, timedOut: false })).toBe(1);
    expect(onceExitCode({ failed: 0, timedOut: true })).toBe(2);
    expect(onceExitCode({ failed: 0, timedOut: false, error: true })).toBe(1);
    expect(queueDrained({ running: 0, due: 0, later: 3 }, 0)).toBe(true);
    expect(queueDrained({ running: 0, due: 1, later: 0 }, 0)).toBe(false);
    expect(queueDrained({ running: 0, due: 0, later: 0 }, 1)).toBe(false);
  });
});

describe("start af Cloud Run-jobbet fra webtjenesten", () => {
  const env = { APP_RUNNER: "cloud-run-job", WORKER_JOB: "growth-worker", WORKER_JOB_REGION: "europe-north1", WORKER_JOB_PROJECT: "akvariet-demo" };
  const deps = (fetch: typeof globalThis.fetch, extra: object = {}) => ({
    env, fetch, accessToken: async () => "fixture-token", busy: async () => false, startedAt: async () => 0, now: () => 1_000_000, ...extra,
  });
  beforeEach(() => { resetRunnerState(); vi.spyOn(console, "info").mockImplementation(() => undefined); });
  afterEach(() => vi.restoreAllMocks());

  it("gør intet uden APP_RUNNER=cloud-run-job", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(triggerJobRunner({ env: {}, fetch })).resolves.toEqual({ status: "local" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("kalder jobs.run med tjenestens token", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ name: "operations/x" }));
    await expect(triggerJobRunner(deps(fetch))).resolves.toEqual({ status: "started" });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://run.googleapis.com/v2/projects/akvariet-demo/locations/europe-north1/jobs/growth-worker:run");
    expect(init).toMatchObject({ method: "POST", headers: { Authorization: "Bearer fixture-token" } });
  });

  it("starter ikke en ny kørsel, mens en kører eller er ved at starte", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
    await expect(triggerJobRunner(deps(fetch, { busy: async () => true }))).resolves.toEqual({ status: "running" });
    expect(fetch).not.toHaveBeenCalled();
    await triggerJobRunner(deps(fetch));
    await expect(triggerJobRunner(deps(fetch, { now: () => 1_030_000 }))).resolves.toEqual({ status: "pending" });
    expect(fetch).toHaveBeenCalledTimes(1);
    // Den startede kørsel er allerede færdig: et nyt job skal have en ny kørsel.
    await expect(triggerJobRunner(deps(fetch, { now: () => 1_030_000, startedAt: async () => 1_010_000 }))).resolves.toEqual({ status: "started" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("giver en tydelig besked ved manglende tilladelse, og jobbet bliver i køen", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("{}", { status: 403 }));
    const result = await triggerJobRunner(deps(fetch));
    expect(result.status).toBe("permission_denied");
    expect(result.message).toMatch(/venter til den daglige kørsel.*run\.jobs\.run/);
  });

  it("melder manglende opsætning og netværksfejl uden at kaste", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => { throw new Error("netværk"); });
    await expect(triggerJobRunner({ ...deps(fetch), env: { APP_RUNNER: "cloud-run-job" } })).resolves.toMatchObject({ status: "not_configured" });
    await expect(triggerJobRunner(deps(fetch))).resolves.toMatchObject({ status: "failed" });
    const missing = vi.fn<typeof globalThis.fetch>(async () => new Response("{}", { status: 404 }));
    await expect(triggerJobRunner(deps(missing))).resolves.toMatchObject({ status: "failed", message: expect.stringContaining("findes ikke") });
  });
});

describe("køstatus før første kørsel", () => {
  it("læser kun, medmindre der annulleres med det præcise antal", () => {
    expect(parseQueueArgs([])).toEqual({ cancel: false, kinds: null, confirm: null });
    const args = parseQueueArgs(["--cancel-waiting", "--kind=sync,export", "--confirm=3"]);
    expect(args).toEqual({ cancel: true, kinds: ["sync", "export"], confirm: 3 });
    expect(cancellationAllowed(args, 3)).toBe(true);
    expect(cancellationAllowed(args, 4)).toBe(false);
    expect(cancellationAllowed({ ...args, confirm: null }, 3)).toBe(false);
    expect(cancellationAllowed(parseQueueArgs(["--confirm=3"]), 3)).toBe(false);
    expect(() => parseQueueArgs(["--kind=ukendt"])).toThrow(/Ukendt jobtype/);
    expect(() => parseQueueArgs(["--confirm=-1"])).toThrow();
  });

  it("viser antal, typer og datoer, men intet indhold", () => {
    const text = formatQueueReport(
      [{ kind: "sync", state: "queued", count: 4, oldest: "2026-09-10 08:00:00+00", nextDue: "2026-09-10 08:00:00+00" }],
      [{ state: "queued", count: 4 }, { state: "succeeded", count: 120 }],
      [{ name: "growth-general", state: "created", count: 4 }],
    );
    expect(text).toContain("sync · queued · 4 · 2026-09-10 · 2026-09-10");
    expect(text).toContain("succeeded: 120");
    expect(text).toContain("growth-general · created · 4");
  });
});
