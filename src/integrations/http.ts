import { SourceError } from "./source-contract";

interface HttpOptions {
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxAttempts?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  classifyError?: (payload: unknown, response: Response) => SourceError | undefined;
}

const defaultSleep: NonNullable<HttpOptions["sleep"]> = async (ms, signal) => {
  if (signal?.aborted) throw new SourceError("cancelled", "Kildekaldet blev afbrudt.", 409);
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new SourceError("cancelled", "Kildekaldet blev afbrudt.", 409));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
};

export function retryDelay(value: string | null, now = Date.now()) {
  if (value === null) return undefined;
  const seconds = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(seconds) ? Math.max(0, seconds) : undefined;
}

function responseError(response: Response) {
  const retryAfterMs = retryDelay(response.headers.get("retry-after"));
  switch (response.status) {
    case 401: return new SourceError("invalid_credentials", "Kilden afviste login eller adgangsnøgle.", 401);
    case 403: return new SourceError("missing_scope", "Kilden gav ikke adgang til det valgte omfang.", 403);
    case 404: return new SourceError("source_not_found", "Kilden kunne ikke finde den valgte konto eller ressource.", 404);
    case 408: return new SourceError("source_timeout", "Datakilden nåede ikke at svare.", 504, true, retryAfterMs);
    case 429: return new SourceError("rate_limited", "Kilden har midlertidigt begrænset antallet af kald.", 429, true, retryAfterMs);
    default: {
      if (response.status >= 500) {
        return new SourceError("source_unavailable", "Kilden har en midlertidig driftsfejl.", 502, true, retryAfterMs);
      }
      return new SourceError("source_rejected_request", "Kilden afviste den valgte forespørgsel.", 422);
    }
  }
}

async function parseJson(response: Response, maxBytes: number) {
  if (!response.body) throw new SourceError("schema_changed", "Kildens svar mangler data.", 502);
  const declaredBytes = Number(response.headers.get("content-length") ?? 0);
  if (declaredBytes > maxBytes) {
    await response.body.cancel();
    throw new SourceError("source_response_limit", "Kildens svar overstiger den tilladte størrelse.", 502);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new SourceError("source_response_limit", "Kildens svar overstiger den tilladte størrelse.", 502);
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, length).toString("utf8")) as unknown;
  } catch {
    throw new SourceError("schema_changed", "Kildens svar kunne ikke læses som JSON.", 502);
  }
}

/**
 * Read operations may use HTTP POST, but only retry when their caller explicitly asks.
 * Never pass a mutating endpoint to this helper with retries enabled.
 */
export async function requestJson(url: URL | string, init: RequestInit = {}, options: HttpOptions = {}) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const attempts = Math.min(4, options.maxAttempts ?? 1);
  const timeoutMs = options.timeoutMs ?? 14_000;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (options.signal?.aborted) throw new SourceError("cancelled", "Kildekaldet blev afbrudt.", 409);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    let problem: SourceError;
    try {
      const response = await fetcher(url, { ...init, redirect: "error", signal });
      if (response.ok) return await parseJson(response, options.maxResponseBytes ?? 16_777_216);
      problem = responseError(response);
      if (options.classifyError) {
        // Providers can encode authorization and rate errors in HTTP 400. Read only a
        // small bounded body for the caller's numeric classifier. Do not retain the body.
        const payload = await parseJson(response, 8192).catch(() => undefined);
        problem = options.classifyError(payload, response) ?? problem;
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
    } catch (error) {
      if (options.signal?.aborted) throw new SourceError("cancelled", "Kildekaldet blev afbrudt.", 409);
      if (error instanceof SourceError) problem = error;
      else if (timeout.aborted || (error instanceof Error && error.name === "TimeoutError")) {
        problem = new SourceError("source_timeout", "Datakilden nåede ikke at svare.", 504, true);
      } else {
        problem = new SourceError("source_unavailable", "Forbindelsen til kilden kunne ikke gennemføres.", 502, true);
      }
    }
    // Persist/requeue long waits through the worker. The adapter never shortens Retry-After.
    if (attempt === attempts || !problem.retryable || (problem.retryAfterMs ?? 0) > 8_000) throw problem;
    const backoff = 350 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
    await (options.sleep ?? defaultSleep)(problem.retryAfterMs ?? backoff, options.signal);
  }
  throw new SourceError("source_unavailable", "Kilden kunne ikke kontaktes.", 502, true);
}
