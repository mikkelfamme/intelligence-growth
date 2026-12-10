"use client";

import { useCallback, useEffect, useState } from "react";

export type Data = Record<string, unknown>;
export type Entry = { id: string; kind: string; version: number; data: Data; createdAt: string; updatedAt: string; archivedAt: string | null };
export type Collection = { items: Entry[]; total: number };
export type Envelope<T> = { data: T; meta?: Data; warnings?: unknown[]; request_id?: string };
export type Scope = { from: string; to: string; compareFrom: string; compareTo: string; product: string; market: string; channel: string; comparison: string };

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code = "network_error", readonly retryable = false, readonly fields?: unknown) {
    super(message);
  }
}

export function object(value: unknown): Data {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
}
export function array<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : [];
}
export function string(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : fallback;
}
export function number(value: unknown, fallback: number | null = null): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
export function count(value: unknown, digits = 0): string {
  const parsed = number(value);
  return parsed === null ? "—" : new Intl.NumberFormat("da-DK", { maximumFractionDigits: digits }).format(parsed);
}
export function money(value: unknown, currency = "DKK", digits = 0): string {
  const parsed = number(value);
  if (parsed === null) return "—";
  if (!/^[A-Z]{3}$/.test(currency)) return count(parsed, digits);
  return new Intl.NumberFormat("da-DK", { style: "currency", currency, maximumFractionDigits: digits, minimumFractionDigits: digits }).format(parsed);
}
export function pct(value: unknown, digits = 1): string {
  const parsed = number(value);
  return parsed === null ? "—" : new Intl.NumberFormat("da-DK", { style: "percent", maximumFractionDigits: digits }).format(parsed);
}
export function dateText(value: unknown, withYear = true): string {
  if (typeof value !== "string" || !value) return "—";
  const date = new Date(value.length === 10 ? value + "T12:00:00Z" : value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: withYear ? "numeric" : undefined, timeZone: "Europe/Copenhagen" }).format(date);
}
export function localDate(value = new Date()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Copenhagen", year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
}
export function shiftDate(value: string, days: number) {
  const day = new Date(value + "T12:00:00Z");
  if (Number.isNaN(day.getTime())) return value;
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}
export function defaultScope(asOf?: Date): Scope {
  const today = localDate(asOf);
  return { from: shiftDate(today, -28), to: shiftDate(today, -1), compareFrom: "", compareTo: "", product: "", market: "", channel: "", comparison: "" };
}
export function scoped(path: string, scope: Partial<Scope> = {}, extra: Record<string, string | undefined> = {}) {
  const [base, query] = path.split("?", 2);
  const params = new URLSearchParams(query);
  for (const [key, value] of Object.entries({ ...scope, ...extra })) {
    if (value) params.set(key, value);
    else params.delete(key);
  }
  return base + (params.size ? "?" + params.toString() : "");
}

export async function request<T>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal; key?: string } = {}): Promise<Envelope<T>> {
  const method = options.method ?? "GET";
  const multipart = options.body instanceof FormData;
  const headers = new Headers({ Accept: "application/json" });
  if (!multipart && options.body !== undefined) headers.set("Content-Type", "application/json");
  if (method !== "GET") headers.set("Idempotency-Key", options.key ?? crypto.randomUUID());
  const response = await fetch("/api/v1" + (path.startsWith("/") ? path : "/" + path), {
    method, headers, credentials: "same-origin", cache: "no-store", signal: options.signal,
    body: options.body === undefined ? undefined : multipart ? options.body as FormData : JSON.stringify(options.body),
  }).catch((error: unknown) => {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError("Forbindelsen blev afbrudt. Prøv igen.", 0, "network_error", true);
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const caught = object(object(payload).error);
    throw new ApiError(string(caught.message, "Forespørgslen kunne ikke gennemføres."), response.status,
      string(caught.code, "request_failed"), caught.retryable === true, caught.field_errors);
  }
  return payload as Envelope<T>;
}

export function useLoad<T>(path: string | null) {
  const [result, setResult] = useState<{ path: string; revision: number; envelope?: Envelope<T>; error?: Error }>();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    request<T>(path, { signal: controller.signal })
      .then((envelope) => { if (!controller.signal.aborted) setResult({ path, revision, envelope }); })
      .catch((error: Error) => {
        if (!controller.signal.aborted) setResult((previous) => ({
          path, revision, error, envelope: previous?.path === path ? previous.envelope : undefined,
        }));
      });
    return () => controller.abort();
  }, [path, revision]);
  const current = result?.path === path ? result : undefined;
  return { data: current?.envelope?.data, meta: current?.envelope?.meta, warnings: current?.envelope?.warnings,
    error: current?.revision === revision ? current.error : undefined, loading: Boolean(path && current?.revision !== revision), reload };
}

export function rows(value: unknown): Entry[] {
  return Array.isArray(value) ? array<Entry>(value) : array<Entry>(object(value).items);
}
export function title(entry: Entry) {
  return string(entry.data.title ?? entry.data.name ?? entry.data.provider, entry.kind);
}
export function isJob(value: unknown): value is { job_id: string; status_url?: string } {
  return typeof object(value).job_id === "string";
}
