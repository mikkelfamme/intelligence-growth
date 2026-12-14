import { GoogleAuth } from "google-auth-library";
import type { PoolClient } from "pg";
import { connection } from "../db/client";
import { list } from "../db/store";

// Højst én kørsel ad gangen: workeren i once-tilstand holder en advisory lock i PostgreSQL,
// mens den kører. Webtjenesten starter kun Cloud Run-jobbet, når låsen er fri.
const lockSql = "hashtextextended('growth:job-runner',0)";
const CLOUD_PLATFORM = "https://www.googleapis.com/auth/cloud-platform";

export async function holdRunnerLock(): Promise<{ release: () => Promise<void> } | null> {
  const { pool } = await connection();
  const client: PoolClient = await pool.connect();
  try {
    const result = await client.query<{ locked: boolean }>(`select pg_try_advisory_lock(${lockSql}) as locked`);
    if (!result.rows[0]?.locked) { client.release(); return null; }
  } catch (error) { client.release(); throw error; }
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      try { await client.query(`select pg_advisory_unlock(${lockSql})`); } finally { client.release(); }
    },
  };
}

export async function runnerBusy() {
  const lock = await holdRunnerLock();
  if (!lock) return true;
  await lock.release();
  return false;
}

async function workerStartedAt() {
  const marker = (await list("system", { filters: { kind: "worker" }, limit: 1 }))[0];
  const value = marker?.data.startedAt;
  return typeof value === "string" ? Date.parse(value) : 0;
}

export type RunnerStatus = "local" | "started" | "running" | "pending" | "permission_denied" | "not_configured" | "failed";
export type RunnerResult = { status: RunnerStatus; message?: string };
export type RunnerDeps = {
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof globalThis.fetch;
  accessToken?: () => Promise<string>;
  projectId?: () => Promise<string>;
  busy?: () => Promise<boolean>;
  startedAt?: () => Promise<number>;
  now?: () => number;
};

const waiting = "Jobbet er sat i kø og venter til den daglige kørsel.";
let auth: GoogleAuth | undefined;
let lastTrigger = 0;
/** Kun til tests. */
export function resetRunnerState() { lastTrigger = 0; }

/**
 * Starter en kørsel af Cloud Run-jobbet (jobs.run i Run Admin API v2) med tjenestens ADC,
 * når APP_RUNNER=cloud-run-job. Kaster aldrig: jobbet står i køen uanset udfaldet.
 */
export async function triggerJobRunner(deps: RunnerDeps = {}): Promise<RunnerResult> {
  const env = deps.env ?? process.env;
  if (env.APP_RUNNER !== "cloud-run-job") return { status: "local" };
  const log = (status: RunnerStatus, http?: number) => console.info(JSON.stringify({ event: "job_runner_trigger", status, ...(http ? { http } : {}) }));
  const job = env.WORKER_JOB;
  const region = env.WORKER_JOB_REGION;
  if (!job || !region || !/^[a-z][a-z0-9-]{0,62}$/.test(job) || !/^[a-z]+-[a-z]+\d+$/.test(region)) {
    log("not_configured");
    return { status: "not_configured", message: `${waiting} Baggrundsjobbet kan ikke startes, fordi WORKER_JOB eller WORKER_JOB_REGION mangler eller er ugyldig.` };
  }
  try {
    const now = (deps.now ?? Date.now)();
    if (await (deps.busy ?? runnerBusy)()) { log("running"); return { status: "running" }; }
    // En netop startet kørsel har endnu ikke taget låsen. Den finder også dette job.
    if (now - lastTrigger < 90_000 && await (deps.startedAt ?? workerStartedAt)() < lastTrigger) { log("pending"); return { status: "pending" }; }
    auth ??= new GoogleAuth({ scopes: [CLOUD_PLATFORM] });
    const project = env.WORKER_JOB_PROJECT || await (deps.projectId ?? (() => auth!.getProjectId()))();
    const token = await (deps.accessToken ?? (async () => {
      const value = await auth!.getAccessToken();
      if (!value) throw new Error("no_token");
      return value;
    }))();
    const url = `https://run.googleapis.com/v2/projects/${encodeURIComponent(project)}/locations/${region}/jobs/${job}:run`;
    const response = await (deps.fetch ?? globalThis.fetch)(url, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) { lastTrigger = now; log("started"); return { status: "started" }; }
    if (response.status === 401 || response.status === 403) {
      log("permission_denied", response.status);
      return { status: "permission_denied", message: `${waiting} Webtjenesten har ikke tilladelse til at starte Cloud Run-jobbet (run.jobs.run). Bed en administrator om rollen Cloud Run Jobs Executor på jobbet. Se docs/OPERATIONS.md › Cloud Run Job.` };
    }
    log("failed", response.status);
    return { status: "failed", message: `${waiting} Cloud Run-jobbet kunne ikke startes (HTTP ${response.status}${response.status === 404 ? ": jobbet findes ikke i projektet eller regionen" : ""}).` };
  } catch {
    log("failed");
    return { status: "failed", message: `${waiting} Cloud Run-jobbet kunne ikke startes. Se loggen for job_runner_trigger.` };
  }
}
