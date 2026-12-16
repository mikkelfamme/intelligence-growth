import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { connection } from "../db/client";
import type { DataMode } from "../db/config";
import { publishSnapshot, recordSourceFailure } from "../db/facts";
import { fingerprint } from "../db/hash";
import { createInTransaction, get, getInTransaction, list, patch, patchInTransaction, type RecordData } from "../db/store";
import { discoverBigQueryCoverage } from "../integrations/bigquery";
import {
  executeGoogleChange, GOOGLE_ADS_API, googleChangeDigest, googleChangeSchema,
  prepareGoogleChange, reconcileGoogleChange, type GooglePreparedChange,
} from "../integrations/google-ads";
import { inspectSearchConsole } from "../integrations/search-console";
import { KlaviyoError, klaviyoRuntime } from "../integrations/klaviyo";
import { VERIFIED_PARKING_LINK, checkPage, checkPageSpeed, demoPageCheck } from "../integrations/seo";
import {
  SourceError, asSourceProvider, configuredSource, dateRangeSchema, sourceConfigSchema, sourceSetup,
  syncSource, verifySource, type SourceConfig, type SourceRange, type SourceRuntime, type SourceVerification,
} from "../integrations/sources";
import { AppError, appAsOf, localDay } from "./contracts";
import { mergeCoverage, mergeSynced } from "./once-plan";
import { reserveKlaviyoRequest, runKlaviyoSync, runKlaviyoVerification } from "./journey-service";
import { localQuotaDates, numericSetting, reserveBigQueryBytes, reserveQuota } from "./quota";
import {
  workspaceBigQueryActive, workspaceBigQueryProject, workspaceBigQueryRequestLimit,
  workspaceGoogleAccessToken, workspaceLiveEnabled, workspaceRuntimeConfig,
} from "./workspace-live";
import { readWorkspaceHistory } from "./workspace-history";

const sourceNames = {
  bigquery: "BigQuery", google_ads: "Google Ads", ga4: "GA4", meta: "Meta", search_console: "Search Console",
  microsoft_ads: "Bing Ads", openai_ads: "OpenAI Ads",
  pagespeed: "PageSpeed", tickets: "Billetsystem", parking: "Parkering", manual: "Import", klaviyo: "Klaviyo",
} as const;

export type PageCheckStep = "http" | "inspect" | "pagespeed" | "rendered";

function json(value: unknown) {
  return z.json().parse(JSON.parse(JSON.stringify(value)));
}

function errorDetails(error: unknown) {
  if (!(error instanceof Error)) return { code: "source_error", message: "Kørsel kunne ikke gennemføres." };
  const code = "code" in error && typeof error.code === "string" ? error.code : "source_error";
  const retryable = "retryable" in error && error.retryable === true;
  const retryAfterMs = "retryAfterMs" in error && typeof error.retryAfterMs === "number" ? error.retryAfterMs : undefined;
  // Unclassified errors may include provider internals or credentials. Never persist their message.
  return {
    code, message: code === "source_error" ? "Kildekørslen kunne ikke gennemføres." : error.message,
    retryable, retryAfterMs,
  };
}

function changedConnection() {
  return new SourceError("source_config_changed", "Forbindelsens konfiguration blev ændret under kørslen. Start en ny kørsel.", 409);
}

function requiredConnection(row: RecordData) {
  if (row.kind !== "connection" || row.archivedAt || typeof row.data.provider !== "string") throw changedConnection();
  return row.data.provider;
}

function sameConfiguration(before: RecordData, after: RecordData | null) {
  return after && !after.archivedAt && before.data.provider === after.data.provider &&
    before.data.segmentId === after.data.segmentId && before.data.workspaceLive === after.data.workspaceLive &&
    fingerprint(before.data.config ?? {}) === fingerprint(after.data.config ?? {});
}

function readOptions(row: RecordData) {
  const raw = sourceConfigSchema.safeParse(row.data.config ?? {});
  if (!raw.success) throw new SourceError("validation_error", "Kildekonfigurationen indeholder ugyldige felter.", 422);
  return raw.data;
}

export function sourceRuntime(mode: DataMode, provider: string, signal?: AbortSignal): SourceRuntime {
  const workspace = workspaceLiveEnabled(mode);
  const workspaceBigQuery = workspace && provider === "bigquery";
  const reserveExternalCall = async () => {
    const rawLimit = process.env.EXTERNAL_API_REQUESTS_PER_MINUTE;
    const limit = numericSetting(rawLimit, workspaceBigQuery ? workspaceBigQueryRequestLimit : 45, 1, 1000);
    try {
      await reserveQuota([{ resource: `API ${provider}`, window: localQuotaDates().minute, amount: 1, limit }]);
    } catch {
      throw new SourceError("external_budget_reached", "Minutloftet for denne API-forbindelse er nået.", 429, true, 60_000);
    }
  };
  return {
    mode,
    signal,
    ...(workspace && ["bigquery", "ga4", "search_console"].includes(provider) ? { accessToken: workspaceGoogleAccessToken } : {}),
    ...(workspaceBigQuery ? { bigQueryQuotaProject: workspaceBigQueryProject } : {}),
    now: () => new Date(appAsOf(mode)),
    reserveBigQueryBytes,
    fetch: async (input, init) => {
      await reserveExternalCall();
      return await fetch(input, init);
    },
  };
}

function nextScheduled(provider: string, at: string, config: SourceConfig, workspace = false) {
  if (config.paused || !config.activated || !["google_ads", "meta", "bigquery", "ga4", "search_console", "microsoft_ads", "openai_ads"].includes(provider)) return null;
  const day = localDay(at);
  const candidate = day.toZonedDateTime({ timeZone: "Europe/Copenhagen", plainTime: "09:00" }).toInstant();
  if (!workspace && Temporal.Instant.compare(candidate, at) > 0) return candidate.toString();
  return day.add({ days: 1 }).toZonedDateTime({ timeZone: "Europe/Copenhagen", plainTime: "09:00" }).toInstant().toString();
}

async function effectiveOptions(row: RecordData, provider: string, mode: DataMode) {
  const raw = readOptions(row);
  if (!workspaceLiveEnabled(mode)) return raw;
  if (row.data.workspaceLive !== true) throw new SourceError("source_not_configured", "Vælg kilden under Liveforbindelser i arbejdsrummet.", 409);
  const config = workspaceRuntimeConfig(provider, { ...raw, ...(provider === "ga4" ? { ga4UtmOnly: await workspaceBigQueryActive() } : {}) });
  if (provider === "bigquery") {
    const directBing = (await list("connection", { filters: { workspaceLive: true, provider: "microsoft_ads" }, limit: 1 }))[0];
    const bing = sourceConfigSchema.safeParse(directBing?.data.config);
    if (bing.success && bing.data.activated && !bing.data.paused) {
      config.mappings = config.mappings?.filter(mapping => mapping.table !== "campaign_performance_daily");
    }
  }
  return config;
}

async function verifyWorkspaceSegment(row: RecordData, mode: DataMode, signal?: AbortSignal) {
  const config = await effectiveOptions(row, "klaviyo", mode);
  const segmentId = typeof row.data.segmentId === "string" ? row.data.segmentId : "";
  if (!config.activated || config.paused || !segmentId || !process.env.KLAVIYO_PRIVATE_API_KEY) {
    throw new SourceError("source_not_configured", "Tilslut læseadgang til Årskort-segmentet først.", 409);
  }
  const checkedAt = appAsOf(mode);
  let fields;
  try {
    const members = await klaviyoRuntime({ signal, reserveRequest: reserveKlaviyoRequest }).segmentMembers(segmentId);
    fields = { status: "working", source: "provider", liveVerified: true, lastSuccess: checkedAt, memberCount: members.length, errorMessage: null };
  } catch (error) {
    if (!(error instanceof KlaviyoError)) throw error;
    const permission = [401, 403].includes(error.status);
    fields = { status: permission ? "missing_permission" : "error", errorMessage: permission
      ? "Klaviyo gav ikke læseadgang til segmentet. Kontrollér nøglens adgang til segmenter og profiler."
      : "Årskort-segmentet kunne ikke læses. Kontrollér segment-id og prøv igen." };
  }
  signal?.throwIfAborted();
  const latest = await get("connection", row.id);
  if (!sameConfiguration(row, latest) || !latest) throw changedConnection();
  const saved = await patch("connection", row.id, latest.version, { ...fields, lastAttempt: checkedAt }, { actor: "worker:connection_verify" });
  return { ...fields, connection: saved };
}

function verificationFields(result: SourceVerification, previous: Pick<RecordData, "data">) {
  return {
    status: result.status,
    liveVerified: result.liveVerified,
    source: result.source,
    scopes: result.scopes,
    capabilities: result.capabilities,
    missing: result.missing,
    lastAttempt: result.checkedAt,
    lastVerifiedAt: result.source === "provider" && !result.error ? result.checkedAt : previous.data.lastVerifiedAt ?? null,
    errorCode: result.error?.code ?? null,
    errorMessage: result.error?.message ?? null,
    verificationMetadata: result.metadata ? json(result.metadata) : null,
  };
}

export function initialConnectionOptions(mode: DataMode) {
  const definitions = [];
  for (const [provider, name] of Object.entries(sourceNames)) {
    if (provider === "klaviyo") {
      const configured = Boolean(process.env.KLAVIYO_PRIVATE_API_KEY);
      definitions.push({
        provider,
        name,
        status: mode === "demo" || mode === "test" ? "configured" : configured ? "configured" : "not_configured",
        config: {},
        missing: configured ? [] : ["KLAVIYO_PRIVATE_API_KEY, read-scopes og revisionslåste metrik-id'er"],
        liveVerified: false,
      });
      continue;
    }
    try {
      const config = configuredSource(provider, {});
      const setup = sourceSetup(provider, config, { mode });
      definitions.push({
        ...verificationFields(setup, { data: {} }), name, provider, config: json(config),
      });
    } catch {
      definitions.push({
        provider, name, config: {}, status: "not_configured", liveVerified: false,
        missing: ["Ret formatet i serverens opsætning til denne kilde."],
      });
    }
  }
  return definitions;
}

export async function runSourceVerification(row: RecordData, mode: DataMode, signal?: AbortSignal) {
  const provider = requiredConnection(row);
  if (provider === "klaviyo") return workspaceLiveEnabled(mode) ? verifyWorkspaceSegment(row, mode, signal) : runKlaviyoVerification(row, mode, signal);
  const result = await verifySource(provider, await effectiveOptions(row, provider, mode), sourceRuntime(mode, provider, signal));
  const latest = await get("connection", row.id);
  if (!sameConfiguration(row, latest) || !latest) throw changedConnection();
  const saved = await patch("connection", row.id, latest.version, verificationFields(result, latest), { actor: "worker:connection_verify" });
  return { ...result, connection: saved };
}

function configWithFingerprint(provider: string, config: SourceConfig, row: RecordData) {
  const settings = configuredSource(provider, config);
  if (provider === "bigquery" && Array.isArray(settings.mappings)) {
    const map = z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)).safeParse(row.data.schemaFingerprints ?? {});
    if (map.success) settings.mappings = settings.mappings.map((mapping) => mapping.expectedFingerprint ? mapping : {
      ...mapping, expectedFingerprint: map.data[mapping.table],
    });
  }
  return settings;
}

export async function discoverWorkspaceBigQueryCoverage(row: RecordData, mode: DataMode, signal?: AbortSignal) {
  const provider = requiredConnection(row);
  if (provider !== "bigquery" || !workspaceLiveEnabled(mode)) throw changedConnection();
  const config = configWithFingerprint(provider, await effectiveOptions(row, provider, mode), row);
  if (!config.activated || config.paused) throw changedConnection();
  return discoverBigQueryCoverage(config, sourceRuntime(mode, provider, signal));
}

export async function runSourceSync(row: RecordData, inputRange: SourceRange, mode: DataMode, signal?: AbortSignal, options?: { tables?: string[]; historyStep?: true }) {
  const selectedProvider = requiredConnection(row);
  const workspace = workspaceLiveEnabled(mode);
  if (selectedProvider === "klaviyo") return workspace ? verifyWorkspaceSegment(row, mode, signal) : runKlaviyoSync(row, inputRange, mode, signal);
  const provider = asSourceProvider(selectedProvider);
  const config = configWithFingerprint(provider, await effectiveOptions(row, provider, mode), row);
  const { tables, historyStep } = options ?? {};
  const history = historyStep ? readWorkspaceHistory(row) : undefined;
  if (workspace && provider === "bigquery" && tables) {
    config.mappings = config.mappings?.filter(mapping => tables.includes(mapping.table));
    if (!config.mappings?.length) return { status: "empty", snapshotId: null };
  }
  const range = dateRangeSchema.parse(inputRange);
  const dbRange = { start: range.from, end: range.to };
  const runtime = sourceRuntime(mode, provider, signal);
  const observedAt = runtime.now!().toISOString();
  try {
    const result = await syncSource(provider, config, range, runtime);
    const { media, business, search, attribution, webCampaigns, events } = result;
    const rowCounts = { media: media.length, business: business.length, search: search.length, attribution: attribution.length, webCampaigns: webCampaigns.length, events: events.length };
    const providers = [...new Set([...media, ...business, ...search, ...attribution, ...webCampaigns, ...events].map((fact) => fact.source))];
    const { db } = await connection();
    return await db.transaction(async (tx) => {
      const latest = await getInTransaction(tx, "connection", row.id, { lock: true });
      if (!sameConfiguration(row, latest) || !latest) throw changedConnection();
      if (history) {
        const currentHistory = readWorkspaceHistory(latest);
        if (currentHistory?.id !== history.id || currentHistory?.step !== history.step || currentHistory.status !== "running") throw changedConnection();
      }
      const snapshot = await publishSnapshot(provider, dbRange, { media, business, search, attribution, webCampaigns, events }, {
        coverageStatus: result.coverageStatus,
        observedAt,
        missingDates: result.missingDates,
        preserveCompletePartitions: workspace,
        fields: {
          providers, source: result.source, liveVerified: result.liveVerified, rowCounts,
          schemaFingerprints: result.schemaFingerprints ?? {}, warnings: result.warnings,
          ...(result.coverageByMapping ? { coverageByMapping: result.coverageByMapping } : {}),
        },
        cursor: result.cursor,
        watermark: result.watermark,
      }, tx);
      const stale = result.source === "provider" && result.coveredTo &&
        Temporal.PlainDate.from(result.coveredTo).until(range.to).days > (config.lookbackDays ?? 0) + 1;
      const status = stale ? "stale" : result.coverageStatus === "complete" ? "working" : "partial";
      const fields = {
        status, lastAttempt: observedAt, lastSuccess: result.coveredTo ? observedAt : latest.data.lastSuccess ?? null,
        source: result.source, liveVerified: result.liveVerified,
        lastErrorCode: null, errorCode: null, errorMessage: null,
        // Historik hentet baglæns må ikke flytte kildens nyeste dato tilbage. Se mergeCoverage.
        ...mergeCoverage(latest.data, result), warnings: result.warnings, missingDates: result.missingDates,
        coverageByMapping: result.coverageByMapping ?? null,
        watermark: result.watermark ?? null,
        schemaFingerprints: tables ? { ...latest.data.schemaFingerprints as Record<string, string> | undefined, ...result.schemaFingerprints } : result.schemaFingerprints ?? {},
        snapshotId: snapshot.snapshotId, nextScheduledAt: nextScheduled(provider, observedAt, config, workspace),
        // Den sammenhængende periode, der er hentet uden fejl. Workerens once-tilstand planlægger ud fra den.
        ...mergeSynced(latest.data, range),
        refreshedOn: range.to >= localDay(observedAt).subtract({ days: 1 }).toString() ? localDay(observedAt).toString() : latest.data.refreshedOn ?? null,
      };
      const saved = await patchInTransaction(tx, "connection", row.id, latest.version, fields, { actor: "worker:sync" });
      return {
        connection: saved, snapshotId: snapshot.snapshotId, runId: snapshot.runId, status, ...rowCounts,
        coverageStatus: result.coverageStatus, coveredFrom: result.coveredFrom, coveredTo: result.coveredTo,
        missingDates: result.missingDates, warnings: result.warnings, source: result.source, liveVerified: result.liveVerified,
      };
    });
  } catch (error) {
    const problem = errorDetails(error);
    if (problem.code !== "source_config_changed") {
      await recordSourceFailure(provider, dbRange, problem.code, observedAt);
      const latest = await get("connection", row.id);
      if (latest && sameConfiguration(row, latest)) {
        const status = ["invalid_credentials", "missing_scope"].includes(problem.code) ? "missing_permission"
          : ["cost_limit", "query_budget_reached", "external_budget_reached", "source_paused"].includes(problem.code) ? "paused"
          : ["source_not_configured", "source_not_activated"].includes(problem.code) ? "not_configured"
          : "error";
        await patch("connection", row.id, latest.version, {
          status, lastAttempt: observedAt, errorCode: problem.code, lastErrorCode: problem.code, errorMessage: problem.message,
          nextScheduledAt: workspace && ["missing_permission", "not_configured"].includes(status) ? null : nextScheduled(provider, observedAt, config, workspace),
        }, { actor: "worker:sync" }).catch(() => undefined);
      }
    }
    if (error instanceof SourceError || error instanceof AppError) throw error;
    throw new SourceError(problem.code, problem.message, 502, problem.retryable ?? false, problem.retryAfterMs);
  }
}

async function activeSourceOptions(provider: "search_console" | "pagespeed") {
  const selected = (await list("connection", { limit: 100, filters: { provider } })).find((item) => item.data.config !== undefined);
  if (!selected) throw new SourceError("source_not_configured", `Tilføj en ${sourceNames[provider]}-forbindelse først.`, 409);
  const config = configuredSource(provider, readOptions(selected));
  if (!config.activated || config.paused) {
    throw new SourceError("source_not_activated", `Aktivér den valgte ${sourceNames[provider]}-forbindelse.`, 409);
  }
  return config;
}

function speedFixture(url: string, checkedAt: string) {
  return {
    source: "fixture", checkedAt, requestedUrl: demoPageCheck(url, checkedAt).url, strategy: "mobile",
    lab: { version: "fixture", rendered: true, firstContentfulPaintMs: 1040, largestContentfulPaintMs: 1560, totalBlockingTimeMs: 20 },
    field: null,
  };
}

export async function observePageHttp(url: string, mode: DataMode, signal?: AbortSignal) {
  if (mode === "demo" || mode === "test") return demoPageCheck(url, appAsOf(mode));
  return checkPage(url, { signal });
}

export async function observePageIndex(url: string, mode: DataMode, signal?: AbortSignal) {
  if (mode === "demo" || mode === "test") {
    const observation = demoPageCheck(url, appAsOf(mode));
    return {
      source: "fixture", checkedAt: observation.checkedAt, property: "sc-domain:akvarium.example", url,
      inspectionResult: { indexStatusResult: {
        verdict: observation.noindex ? "FAIL" : "PASS",
        coverageState: observation.noindex ? "Blokering fra noindex" : "Indekseret i fixture",
      } },
    };
  }
  return inspectSearchConsole(url, await activeSourceOptions("search_console"), sourceRuntime(mode, "search_console", signal));
}

export async function runPageCheck(plan: RecordData, mode: DataMode, step: PageCheckStep = "http", signal?: AbortSignal) {
  if (plan.kind !== "seo_plan" || plan.archivedAt || typeof plan.data.url !== "string") {
    throw new SourceError("validation_error", "Gem en landingsside med en godkendt URL før kontrollen.");
  }
  const url = plan.data.url;
  const checkedAt = appAsOf(mode);
  const fixture = ["demo", "test"].includes(mode);
  const runtime = sourceRuntime(mode, step === "inspect" ? "search_console" : "pagespeed", signal);
  try {
    let observation: unknown;
    if (step === "http") observation = await observePageHttp(url, mode, signal);
    else if (step === "inspect") observation = await observePageIndex(url, mode, signal);
    else if (fixture) observation = speedFixture(url, checkedAt);
    else {
      await activeSourceOptions("pagespeed");
      observation = await checkPageSpeed(url, "mobile", runtime);
    }
    const { db } = await connection();
    return await db.transaction(async (tx) => {
      const current = await getInTransaction(tx, "seo_plan", plan.id, { lock: true });
      if (!current || current.archivedAt || current.data.url !== url) {
        throw new SourceError("page_changed", "Landingssidens URL er ændret. Kør kontrollen igen.", 409);
      }
      const stored = await createInTransaction(tx, "page_check", {
        planId: plan.id, planVersion: plan.version, step, url, observedAt: checkedAt,
        status: "completed", source: fixture ? "fixture" : "provider", observation: json(observation),
      }, { actor: "worker:page_check" });
      const field = step === "http" ? "latestCheck" : step === "inspect" ? "latestInspection" : step === "rendered" ? "latestRender" : "latestPageSpeed";
      await patchInTransaction(tx, "seo_plan", current.id, current.version, {
        [field]: { observationId: stored.id, observedAt: checkedAt, ...json(observation) as Record<string, unknown> },
      }, { actor: "worker:page_check" });
      return { id: stored.id, ...stored.data };
    });
  } catch (error) {
    const problem = errorDetails(error);
    const { db } = await connection();
    await db.transaction(async (tx) => {
      await createInTransaction(tx, "page_check", {
        planId: plan.id, planVersion: plan.version, step, url, observedAt: checkedAt, status: "failed", error: json(problem),
      }, { actor: "worker:page_check" });
    }).catch(() => undefined);
    throw error;
  }
}

export const connectionReadOnlyReference = { parking: VERIFIED_PARKING_LINK };

export type GoogleChangeStep = "preview" | "validate" | "activate" | "reconcile";
const changeApproval = z.object({
  id: z.uuid(), version: z.number().int().positive(), digest: z.string().regex(/^[a-f0-9]{64}$/),
  acknowledge: z.literal(true),
});

function fixtureGoogleDraft(input: z.infer<typeof googleChangeSchema>): GooglePreparedChange {
  const campaign = { id: input.campaignId, name: "Demonstrationskampagne", advertisingChannelType: "SEARCH", status: "PAUSED" };
  const base = { provider: "google_ads", apiVersion: GOOGLE_ADS_API, state: "prepared", campaign };
  if (input.kind === "budget") {
    const [whole, fraction = ""] = input.amount.split(".");
    const amountMicros = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
    if (amountMicros === 0n) throw new SourceError("validation_error", "Angiv et positivt dagsbudget.");
    return {
      ...base,
      endpoint: `customers/${input.accountId}/campaignBudgets:mutate`,
      diff: { before: "100", after: input.amount, currency: "DKK", basis: "day" },
      payload: {
        operations: [{ updateMask: "amountMicros", update: { resourceName: `customers/${input.accountId}/campaignBudgets/1`, amountMicros: amountMicros.toString() } }],
        validateOnly: true,
      },
    };
  }
  const list = `customers/${input.accountId}/userLists/${input.userListId}`;
  return {
    ...base,
    endpoint: `customers/${input.accountId}/campaignCriteria:mutate`,
    capability: { status: "not_verified", reason: "Fiktiv kampagne og liste til afprøvning." },
    diff: { addExcludedUserList: list },
    payload: {
      operations: [{ create: { campaign: `customers/${input.accountId}/campaigns/${input.campaignId}`, negative: true, userList: { userList: list } } }],
      validateOnly: true,
    },
  };
}

export async function runGoogleChangeOperation(
  step: GoogleChangeStep, row: RecordData, raw: unknown, mode: DataMode, actorId: string, signal?: AbortSignal,
) {
  if (asSourceProvider(requiredConnection(row)) !== "google_ads") {
    throw new SourceError("unsupported_source", "Vælg en Google Ads-forbindelse til denne ændring.", 422);
  }
  const fixture = ["demo", "test"].includes(mode);
  const config = configuredSource("google_ads", readOptions(row));
  const runtime = sourceRuntime(mode, "google_ads", signal);
  if (!fixture && (!config.activated || config.paused)) {
    throw new SourceError("source_not_activated", "Aktivér den valgte Google Ads-læseforbindelse.", 409);
  }
  if (step === "preview") {
    const data = z.object({ change: googleChangeSchema, key: z.string().max(150).optional() }).parse(raw);
    const prepared = fixture ? fixtureGoogleDraft(data.change) : await prepareGoogleChange(data.change, config, runtime);
    const digest = googleChangeDigest(prepared);
    const { db } = await connection();
    return await db.transaction(async (tx) => {
      const current = await getInTransaction(tx, "connection", row.id, { lock: true });
      if (!sameConfiguration(row, current)) throw changedConnection();
      return await createInTransaction(tx, "external_change", {
        name: data.change.kind === "budget" ? "Google Ads-budget" : "Google Ads-ekskludering",
        provider: "google_ads", connectionId: row.id, connectionConfigDigest: fingerprint(row.data.config ?? {}),
        ownerId: actorId, state: "prepared", fixture, change: data.change, digest, prepared: json(prepared),
      }, { actor: actorId, key: data.key });
    });
  }
  const input = changeApproval.parse(raw);
  if (!fixture && step !== "reconcile" && (mode !== "production" || process.env.LIVE_EXTERNAL_ACTIONS !== "true")) {
    throw new SourceError("external_actions_disabled", "Eksterne Google Ads-ændringer er slået fra.", 403);
  }
  const { db } = await connection();
  const reserved = await db.transaction(async (tx) => {
    const current = await getInTransaction(tx, "connection", row.id, { lock: true });
    if (!sameConfiguration(row, current)) throw changedConnection();
    const change = await getInTransaction(tx, "external_change", input.id, { lock: true });
    if (!change || change.archivedAt || change.data.connectionId !== row.id || change.data.ownerId !== actorId) {
      throw new SourceError("source_not_found", "Den valgte eksterne kladde er ikke tilgængelig.", 404);
    }
    if (change.data.connectionConfigDigest !== fingerprint(row.data.config ?? {})) throw changedConnection();
    if (change.version !== input.version || change.data.digest !== input.digest) {
      throw new SourceError("version_conflict", "Godkendelsen skal matche den aktuelle kladde og dens ændringsoversigt.", 409);
    }
    const state = change.data.state;
    const allowed = step === "reconcile" ? ["submitting", "external_result_unknown", "target_state_observed"] : ["prepared", "validated"];
    if (typeof state !== "string" || !allowed.includes(state)) {
      throw new SourceError("external_result_unknown", "Ændringens aktuelle tilstand kræver afstemning eller en ny kladde.", 409);
    }
    if (step === "reconcile" || step === "validate") return change;
    // Commit the reservation and approval before any provider mutation. A dead worker is now an uncertain submission.
    return await patchInTransaction(tx, "external_change", change.id, change.version, {
      state: "submitting", approval: { actorId, digest: input.digest, approvedAt: runtime.now!().toISOString() },
    }, { actor: actorId });
  });

  try {
    const timestamp = runtime.now!().toISOString();
    const receipt = fixture
      ? { state: step === "validate" ? "validated" : "target_state_observed", checkedAt: timestamp, fixture: true }
      : step === "reconcile"
      ? await reconcileGoogleChange(reserved.data.change, config, runtime)
      : await executeGoogleChange(reserved.data.change, config, runtime, {
        expectedDigest: input.digest, actorId, intent: step, operationState: "ready",
      });
    return await patch("external_change", reserved.id, reserved.version, {
      state: receipt.state, receipt: json(receipt), updatedBy: actorId,
    }, { actor: actorId });
  } catch (error) {
    if (step === "activate" && error instanceof SourceError && [
      "source_rejected_request", "source_not_configured", "unsupported_change", "external_conflict", "approval_required",
      "missing_scope", "invalid_credentials", "external_budget_reached", "rate_limited",
    ].includes(error.code)) {
      await patch("external_change", reserved.id, reserved.version, {
        state: "rejected", error: json(errorDetails(error)),
      }, { actor: actorId }).catch(() => undefined);
    }
    throw error;
  }
}
