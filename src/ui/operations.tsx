"use client";

import { useRouter } from "next/navigation";
import { CircleCheck, RotateCw, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, isJob, object, request, string, useLoad, type Data } from "./api";
import { Details, Fault, Loading, Status } from "./primitives";
import { useWorkspace } from "./workspace";

type Run = { label: string; path: string; body: unknown; method: string; key?: string };
export function useOperation({ resume = false }: { resume?: boolean } = {}) {
  const { filters, href, module } = useWorkspace();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error>();
  const [data, setData] = useState<unknown>();
  const [warnings, setWarnings] = useState<unknown[]>([]);
  const [jobId, setJobId] = useState<string | null>(resume ? filters.get("job") : null);
  const [lastAction, setLastAction] = useState<string>();
  const runRef = useRef<Run | null>(null);
  const job = useLoad<Data>(jobId ? "/jobs/" + encodeURIComponent(jobId) : null);
  const status = string(job.data?.status ?? job.data?.state);
  const terminal = ["completed", "complete", "succeeded", "failed", "cancelled", "canceled", "aborted"].includes(status);
  const jobError = object(job.data?.error);

  useEffect(() => {
    if (!jobId || terminal || job.error || job.loading) return;
    const timer = setTimeout(job.reload, 800);
    return () => clearTimeout(timer);
  }, [jobId, terminal, job.error, job.loading, job.reload]);

  const execute = useCallback(async (run: Run) => {
    setBusy(true);
    setError(undefined);
    setData(undefined);
    setJobId(null);
    setWarnings([]);
    setLastAction(run.label);
    const action = { ...run, key: run.key ?? crypto.randomUUID() };
    runRef.current = action;
    try {
      const response = await request<unknown>(run.path, { method: run.method, body: run.method === "GET" ? undefined : run.body, key: action.key });
      if (isJob(response.data)) {
        setJobId(response.data.job_id);
        if (resume) {
          const extra = Object.fromEntries(filters);
          router.replace(href("/" + module, { ...extra, job: response.data.job_id }));
        }
      } else setData(response.data);
      setWarnings(response.warnings ?? []);
      return response.data;
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Handlingen mislykkedes."));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, [filters, href, module, resume, router]);

  function run(label: string, path: string, body?: unknown, method = "POST") {
    return execute({ label, path, body: body ?? {}, method });
  }

  async function cancel() {
    if (!jobId) return;
    try {
      await request("/jobs/" + encodeURIComponent(jobId) + "/cancel", { method: "POST", body: {} });
      job.reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Jobbet kunne ikke afbrydes."));
    }
  }

  async function restartJob() {
    if (!jobId || jobError.code === "external_result_unknown") return;
    setBusy(true);
    setError(undefined);
    try {
      await request("/jobs/" + encodeURIComponent(jobId) + "/retry", { method: "POST", body: {} });
      job.reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Jobbet kunne ikke genstartes."));
    } finally {
      setBusy(false);
    }
  }

  function retry() {
    if (job.error) job.reload();
    else if (runRef.current && (!(error instanceof ApiError) || error.retryable)) void execute(runRef.current);
  }

  function reset() {
    setData(undefined);
    setLastAction(undefined);
    setWarnings([]);
    setError(undefined);
    setJobId(null);
    if (resume && filters.get("job")) router.replace(href("/" + module, { ...Object.fromEntries(filters), job: undefined }));
  }

  return { run, busy: busy || Boolean(jobId && !terminal && !job.error), error: error ?? job.error, warnings, result: jobId ? job.data?.result ?? job.data?.output : data, jobId, job: job.data, status, terminal,
    jobError: string(jobError.message ?? job.data?.error_message ?? (typeof job.data?.error === "string" ? job.data.error : undefined)),
    jobErrorCode: string(jobError.code), lastAction, cancel, restartJob, retry, reset };
}
export type Operation = ReturnType<typeof useOperation>;

export function OperationResult({ operation, render, compact = false }: {
  operation: Operation; render?: (result: Data, action?: string) => ReactNode; compact?: boolean;
}) {
  const { busy, error, result, warnings, jobId, status, terminal, jobError, jobErrorCode, lastAction, cancel, restartJob, retry } = operation;
  if (!busy && !error && !jobId && result === undefined && !warnings.length) return null;
  return <div className={`operation-result ${compact ? "compact" : ""}`} aria-live="polite">
    {busy && <Loading>{lastAction ?? "Forbereder handling"}…</Loading>}
    {error && <Fault error={error} retry={error instanceof ApiError && error.retryable ? retry : undefined} />}
    {jobId && <div className="status-row" data-testid="job-status">
      <Status value={status || "queued"} /><span className="muted" title={jobId}>Job {jobId.slice(0, 8)}</span>
      {!terminal && <button className="button small" onClick={cancel}><Square size={13} aria-hidden />Afbryd job</button>}
      {["failed", "cancelled", "canceled"].includes(status) && jobErrorCode !== "external_result_unknown" && <button className="button small" disabled={busy} onClick={restartJob}><RotateCw size={13} aria-hidden />Genstart job</button>}
      {jobError && <span className="field-error">{jobError}</span>}
    </div>}
    {warnings.map((warning, index) => <p key={index} className="notice attention">{string(object(warning).message ?? warning, "Databegrænsning. Se resultatets detaljer.")}</p>)}
    {result !== undefined && result !== null && <div>{render ? render(object(result), lastAction) : <Details data={result} />}</div>}
    {result === null && terminal && status === "succeeded" && <div className="notice success"><CircleCheck size={16} aria-hidden />Jobbet er afsluttet.</div>}
    {terminal && status === "failed" && !jobError && <p className="field-error">Jobbet fejlede. Se driftsoversigten for detaljer.</p>}
  </div>;
}

export function ReloadButton({ reload, label = "Opdatér" }: { reload: () => void; label?: string }) {
  return <button className="button small" onClick={reload}><RotateCw size={14} aria-hidden />{label}</button>;
}
