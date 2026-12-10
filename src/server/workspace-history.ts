import { randomUUID } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { connection } from "../db/client";
import { getInTransaction, list, patchInTransaction, type RecordData } from "../db/store";
import { dateCount, SourceError, type SourceRange } from "../integrations/source-contract";
import { AppError, localDay, type Fields } from "./contracts";
import { enqueue, jobDetails } from "./queue";

const batchDays = 14;
const activeStatuses = new Set(["queued", "running", "waiting"]);
const availableDates = z.record(z.string(), z.object({
  from: z.iso.date().nullable(), to: z.iso.date().nullable(),
  status: z.enum(["available", "empty", "missing_access", "not_found"]).optional(), message: z.string().optional(),
}));
const stateSchema = z.object({
  id: z.uuid(), scope: z.enum(["selected", "all"]),
  status: z.enum(["queued", "running", "waiting", "error", "paused", "complete"]),
  from: z.iso.date().nullable(), to: z.iso.date(), nextTo: z.iso.date().nullable(),
  completedDays: z.number().int().nonnegative(), totalDays: z.number().int().nonnegative().nullable(),
  step: z.number().int().nonnegative(), batchDays: z.number().int().min(1).max(batchDays),
  attempts: z.number().int().nonnegative(), nextAttemptAt: z.iso.datetime().nullable(),
  errorMessage: z.string().nullable(), availableByMapping: availableDates.optional(),
});
const jobSchema = z.object({ recordId: z.uuid(), historyId: z.uuid(), step: z.number().int().nonnegative() });
type History = z.infer<typeof stateSchema>;
type Availability = z.infer<typeof availableDates>;
type HistoryStep = z.infer<typeof jobSchema>;

export function readWorkspaceHistory(row?: RecordData) {
  const parsed = stateSchema.safeParse(row?.data.bigQueryHistory);
  return parsed.success ? parsed.data : undefined;
}

function hasActiveHistory(state?: History) {
  return state !== undefined && activeStatuses.has(state.status);
}

function activeConnection(row: RecordData) {
  const config = row.data.config as Fields | undefined;
  return config?.activated === true && config.paused !== true;
}

async function editHistory(id: string, update: (state: History | undefined, row: RecordData) => History | undefined) {
  const { db } = await connection();
  return db.transaction(async tx => {
    const row = await getInTransaction(tx, "connection", id, { lock: true });
    if (!row || row.archivedAt || row.data.provider !== "bigquery" || row.data.workspaceLive !== true) {
      throw new AppError("not_found", "BigQuery-forbindelsen findes ikke.", 404);
    }
    const state = readWorkspaceHistory(row);
    const next = update(state, row);
    if (!next || next === state) return { state, row, changed: false };
    const saved = await patchInTransaction(tx, "connection", id, row.version, { bigQueryHistory: next }, { actor: "worker:bigquery-history" });
    return { state: next, row: saved, changed: true };
  });
}

export async function startWorkspaceHistory(recordId: string, scope: History["scope"], range: SourceRange) {
  const from = scope === "all" ? null : range.from;
  return (await editHistory(recordId, current => {
    if (current && hasActiveHistory(current)) {
      if (current.scope === scope && (scope === "all" || current.from === from && current.to === range.to)) return current;
      throw new AppError("history_in_progress", "BigQuery henter allerede en periode. Sæt hentningen på pause for at vælge en anden.", 409);
    }
    if (current?.status === "paused" && current.scope === scope && (scope === "all" || current.from === from && current.to === range.to)) {
      return { ...current, status: "queued", step: current.step + 1, attempts: 0, nextAttemptAt: null, errorMessage: null };
    }
    return {
      id: randomUUID(), scope, status: "queued", from, to: range.to, nextTo: from ? range.to : null,
      completedDays: 0, totalDays: from ? dateCount(range) : null, step: 0, batchDays,
      attempts: 0, nextAttemptAt: null, errorMessage: null,
      ...(scope === "selected" && current?.availableByMapping ? { availableByMapping: current.availableByMapping } : {}),
    };
  })).state;
}

export async function pauseWorkspaceHistory(recordId: string) {
  return (await editHistory(recordId, state => state && hasActiveHistory(state)
    ? { ...state, status: "paused", nextAttemptAt: null, errorMessage: null, step: state.step + 1 }
    : state)).state;
}

export async function resumeWorkspaceHistory(recordId: string) {
  return (await editHistory(recordId, state => {
    if (state && ["paused", "error"].includes(state.status)) {
      return { ...state, status: "queued", nextAttemptAt: null, errorMessage: null, step: state.step + 1, attempts: 0 };
    }
    if (hasActiveHistory(state)) return state;
    throw new AppError("no_history_to_resume", "Der er ingen BigQuery-hentning at fortsætte.", 409);
  })).state;
}

function sameStep(state: History, input: HistoryStep) {
  return state.id === input.historyId && state.step === input.step && hasActiveHistory(state);
}

async function advanceStep(input: HistoryStep, update: (state: History) => Partial<History>) {
  return editHistory(input.recordId, (state, row) => state && sameStep(state, input) && activeConnection(row)
    ? { ...state, ...update(state), step: state.step + 1 }
    : state);
}

function nextDay(now: Date) {
  return localDay(now.toISOString()).add({ days: 1 }).toZonedDateTime("Europe/Copenhagen").toInstant().toString();
}

function retryStep(state: History, error: unknown, now: Date): Partial<History> {
  const known = error instanceof AppError || error instanceof SourceError ? error : undefined;
  const code = known?.code;
  if (["source_response_limit", "query_budget_reached"].includes(code ?? "") && state.from && state.batchDays > 1) {
    return { status: "queued", batchDays: Math.max(1, Math.floor(state.batchDays / 2)), nextAttemptAt: null, errorMessage: null };
  }
  if (code === "cost_limit") {
    return { status: "waiting", nextAttemptAt: nextDay(now), errorMessage: "Dagens læsegrænse er nået. De hentede perioder er gemt." };
  }
  if (known?.retryable && state.attempts < 4) {
    const suggested = known instanceof SourceError ? known.retryAfterMs ?? 0 : 0;
    return {
      status: "waiting", attempts: state.attempts + 1, errorMessage: known.message,
      nextAttemptAt: new Date(now.getTime() + Math.max(suggested, 5_000 * 2 ** state.attempts)).toISOString(),
    };
  }
  return { status: "error", nextAttemptAt: null, errorMessage: known?.message ?? "BigQuery-hentningen stoppede. Fortsæt fra den gemte dato." };
}

type HistoryHandlers = {
  discover: (row: RecordData, signal?: AbortSignal) => Promise<Availability>;
  sync: (row: RecordData, range: SourceRange, tables: string[] | undefined, signal?: AbortSignal) => Promise<void>;
};

export async function runWorkspaceHistoryStep(raw: unknown, handlers: HistoryHandlers, signal?: AbortSignal, clock = () => new Date()) {
  const input = jobSchema.parse(raw);
  const now = clock();
  const running = await editHistory(input.recordId, (state, row) => state && sameStep(state, input) && activeConnection(row) &&
      (!state.nextAttemptAt || Date.parse(state.nextAttemptAt) <= now.getTime())
    ? { ...state, status: "running", nextAttemptAt: null, errorMessage: null }
    : state);
  const state = running.state;
  if (!running.changed || !state) return { status: "skipped" };
  try {
    signal?.throwIfAborted();
    if (!state.from) {
      const bounds = await handlers.discover(running.row, signal);
      signal?.throwIfAborted();
      const available = Object.values(bounds).filter(entry => entry.from && entry.to && entry.from <= state.to);
      const from = available.flatMap(entry => entry.from ?? []).sort()[0] ?? null;
      const latest = available.flatMap(entry => entry.to ?? []).sort().at(-1);
      const to = latest && latest < state.to ? latest : state.to;
      return (await advanceStep(input, () => ({
        status: from ? "queued" : "complete", availableByMapping: bounds,
        from, to, nextTo: from ? to : null, totalDays: from ? dateCount({ from, to }) : 0, attempts: 0,
      }))).state;
    }
    const to = state.nextTo ?? state.to;
    const start = Temporal.PlainDate.from(to).subtract({ days: state.batchDays - 1 }).toString();
    const range = { from: start < state.from ? state.from : start, to };
    const tables = state.scope === "all" && state.availableByMapping
      ? Object.entries(state.availableByMapping).filter(([, entry]) => entry.from && entry.to && entry.from <= to && entry.to >= range.from).map(([table]) => table)
      : undefined;
    if (tables === undefined || tables.length) await handlers.sync(running.row, range, tables, signal);
    signal?.throwIfAborted();
    return (await advanceStep(input, () => ({
      status: range.from === state.from ? "complete" : "queued", completedDays: state.completedDays + dateCount(range),
      nextTo: range.from === state.from ? null : Temporal.PlainDate.from(range.from).subtract({ days: 1 }).toString(), attempts: 0,
    }))).state;
  } catch (error) {
    if (signal?.aborted) throw error;
    return (await advanceStep(input, current => retryStep(current, error, clock()))).state;
  }
}

export async function scheduleWorkspaceHistory(now = new Date()) {
  const [row] = await list("connection", { filters: { provider: "bigquery", workspaceLive: true }, limit: 1 });
  const state = readWorkspaceHistory(row);
  if (!row || !state || !hasActiveHistory(state) || !activeConnection(row) ||
      state.nextAttemptAt && Date.parse(state.nextAttemptAt) > now.getTime()) return;
  const input = { recordId: row.id, historyId: state.id, step: state.step };
  const job = await enqueue("bigquery_history", input, `${state.id}:${state.step}`);
  const details = await jobDetails(job.job_id);
  if (["failed", "cancelled"].includes(details.status)) {
    await advanceStep(input, () => ({ status: "error", nextAttemptAt: null, errorMessage: "Hentningen blev afbrudt. Fortsæt fra den gemte dato." }));
  }
}
