import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { UserRefreshClient } from "google-auth-library";
import { z } from "zod";
import { connection } from "../db/client";
import { records } from "../db/schema";
import { createInTransaction, list, patchInTransaction, restoreInTransaction, type RecordData } from "../db/store";
import { WORKSPACE_MAPPINGS } from "../integrations/bigquery";
import { GA4_READ_SCOPE } from "../integrations/ga4";
import { BIGQUERY_READ_SCOPE, SEARCH_CONSOLE_READ_SCOPE } from "../integrations/google-auth";
import { SourceError, sourceConfigSchema, sourceSetup, type SourceConfig } from "../integrations/sources";
import { AppError, localDay } from "./contracts";
import { readWorkspaceHistory } from "./workspace-history";
import { workspaceConfig, workspaceGoogleAccounts, workspaceGrantAccounts } from "../config/workspace";

export const workspaceProviderSchema = z.enum(["bigquery", "google_ads", "ga4", "meta", "search_console", "microsoft_ads", "openai_ads", "klaviyo"]);
type WorkspaceProvider = z.infer<typeof workspaceProviderSchema>;

const names: Record<WorkspaceProvider, string> = {
  bigquery: "BigQuery", google_ads: "Google Ads", ga4: "GA4", meta: "Meta Ads", search_console: "Search Console",
  microsoft_ads: "Bing Ads", openai_ads: "OpenAI Ads", klaviyo: "Klaviyo · Årskort",
};
const viaBigQuery = new Set<WorkspaceProvider>(["google_ads", "meta", "search_console"]);
const timeZone = workspaceConfig.timeZone;
const googleAccounts = workspaceGoogleAccounts;
const gscProperty = workspaceConfig.searchConsoleProperty;
const gscExportProperty = workspaceConfig.siteUrl;
const metaAccount = workspaceConfig.metaAccount;
export const workspaceBigQueryProject = workspaceConfig.bigQueryProject;
export const workspaceBigQueryRequestLimit = 200;
const adcSchema = z.object({
  type: z.literal("authorized_user"), client_id: z.string().min(1).max(512),
  client_secret: z.string().min(1).max(512), refresh_token: z.string().min(1).max(4096),
});

export function workspaceLiveEnabled(mode: string, env: NodeJS.ProcessEnv = process.env) {
  return mode === "development" && env.GROWTH_WORKSPACE_LIVE_SOURCES === "true" &&
    /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(env.APP_BASE_URL ?? "");
}

async function workspaceAdc() {
  const folder = process.env.LOCALAPPDATA;
  if (!folder || !isAbsolute(folder)) return null;
  try {
    const file = join(folder, "IntelligenceGrowth", "Data", "Workspace", "GoogleLogin", "application_default_credentials.json");
    const info = await lstat(file);
    if (!info.isFile() || info.size > 32_768) return null;
    const parsed = adcSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function workspaceGoogleAccessToken(scope: string) {
  if (![BIGQUERY_READ_SCOPE, GA4_READ_SCOPE, SEARCH_CONSOLE_READ_SCOPE].includes(scope)) {
    throw new SourceError("missing_scope", "Google-login er kun sat op til de valgte Google-rapporter.", 403);
  }
  const login = await workspaceAdc();
  if (!login) throw new SourceError("invalid_credentials", "Log ind med din Google-konto via Forbind-BigQuery.cmd, og prøv igen.", 401);
  try {
    const client = new UserRefreshClient({ clientId: login.client_id, clientSecret: login.client_secret, refreshToken: login.refresh_token });
    const { token } = await client.getAccessToken();
    if (token) return token;
  } catch { /* Google can include credentials in errors. Return a safe message. */ }
  throw new SourceError("invalid_credentials", "Google-login er udløbet eller afvist. Brug Forbind-BigQuery.cmd igen.", 401);
}

export function workspaceRuntimeConfig(provider: string, raw: SourceConfig): SourceConfig {
  const state = { activated: raw.activated === true, paused: raw.paused === true };
  if (provider === "bigquery") return {
    ...state, project: workspaceBigQueryProject, dataset: workspaceConfig.bigQueryDataset, region: workspaceConfig.bigQueryRegion,
    mappings: WORKSPACE_MAPPINGS.filter(mapping => mapping.role !== "ga4_utm"),
    maxBytesPerQuery: 100 * 1024 ** 2, dailyBytesLimit: 2 * 1024 ** 3,
    maxRequestsPerRun: workspaceBigQueryRequestLimit, lookbackDays: 7,
    googleAccounts, grantAccounts: workspaceGrantAccounts, accountTimezones: Object.fromEntries(googleAccounts.map(id => [id, timeZone])),
    metaAccount, metaTimezone: timeZone, ga4PropertyId: workspaceConfig.ga4PropertyId, ga4Timezone: timeZone, property: gscExportProperty,
  };
  if (provider === "google_ads") return { ...state, googleAccounts, grantAccounts: workspaceGrantAccounts, lookbackDays: 14 };
  if (provider === "ga4") return { ...state, ga4PropertyId: workspaceConfig.ga4PropertyId, lookbackDays: 7,
    ga4UtmOnly: raw.ga4UtmOnly, ga4ShopHostname: workspaceConfig.shopHostname };
  if (provider === "meta") return { ...state, metaAccount, lookbackDays: 14 };
  if (provider === "search_console") return { ...state, property: gscProperty, lookbackDays: 7 };
  return state;
}

function isRunning(row: RecordData) {
  const config = sourceConfigSchema.safeParse(row.data.config ?? {});
  return !row.archivedAt && config.success && config.data.activated === true && config.data.paused !== true;
}

function conflicting(provider: WorkspaceProvider, rows: RecordData[]) {
  return rows.find(row => isRunning(row) && (provider === "bigquery"
    ? viaBigQuery.has(row.data.provider as WorkspaceProvider)
    : viaBigQuery.has(provider) && row.data.provider === "bigquery"));
}

async function prerequisites(provider: WorkspaceProvider, googleLogin: boolean) {
  if (provider === "bigquery") return googleLogin ? [] : ["Log ind på Google med din Google-konto og adgang til BigQuery-visningerne."];
  if (provider === "search_console" && (!googleLogin || process.env.SEARCH_CONSOLE_USE_ADC !== "true")) {
    return ["En særskilt Google-autorisation med Search Console-læseadgang til akvarium.example."];
  }
  if (provider === "ga4" && (!googleLogin || process.env.GA4_USE_ADC !== "true")) {
    return ["En særskilt Google-autorisation med GA4-læseadgang til organisationens ejendom."];
  }
  if (provider === "klaviyo") return process.env.KLAVIYO_PRIVATE_API_KEY && process.env.KLAVIYO_TEST_SEGMENT_ID
    ? [] : ["Klaviyo-læsenøgle og id på segmentet for Årskort købt eller fornyet de seneste 300 dage."];
  try {
    return sourceSetup(provider, workspaceRuntimeConfig(provider, {}), { mode: "development" }).missing;
  } catch {
    return ["Ret konto-id eller format i Live-Connections.env, og start arbejdsrummet igen."];
  }
}

async function importedBigQueryDates() {
  const { pool } = await connection();
  const { rows } = await pool.query<{ mapping: string; from: string; to: string }>(`
    select mapping, min(value->>'from') as "from", max(value->>'to') as "to"
    from growth_dataset_snapshot,
      lateral jsonb_each(case when jsonb_typeof(fields->'coverageByMapping')='object'
        then fields->'coverageByMapping' else '{}'::jsonb end) as coverage(mapping,value)
    where data_mode='development' and source='bigquery' and fields->>'source'='provider'
      and value->>'from' is not null and value->>'to' is not null
    group by mapping`);
  return Object.fromEntries(rows.map(({ mapping, from, to }) => [mapping, { from, to }]));
}

export async function workspaceConnectionList() {
  const [rows, adc] = await Promise.all([list("connection", { filters: { workspaceLive: true } }), workspaceAdc()]);
  const bigQuery = rows.find(row => row.data.provider === "bigquery");
  const history = readWorkspaceHistory(bigQuery);
  const imported = bigQuery?.data.lastSuccess ? await importedBigQueryDates() : {};
  const importedBounds = Object.values(imported);
  const importedFrom = importedBounds.map(entry => entry.from).sort()[0];
  const importedTo = importedBounds.map(entry => entry.to).sort().at(-1);
  const items = await Promise.all(workspaceProviderSchema.options.map(async provider => {
    const row = rows.find(item => item.data.provider === provider);
    const conflict = conflicting(provider, rows);
    return {
      provider, name: names[provider], blockedBy: conflict ? String(conflict.data.name) : null,
      missing: await prerequisites(provider, Boolean(adc)),
      active: row ? isRunning(row) : false, status: row?.data.status ?? "not_configured",
      lastSuccess: row?.data.lastSuccess ?? null, lastAttempt: row?.data.lastAttempt ?? null,
      coveredFrom: (provider === "bigquery" ? importedFrom : undefined) ?? row?.data.coveredFrom ?? null,
      coveredTo: (provider === "bigquery" ? importedTo : undefined) ?? row?.data.coveredTo ?? null,
      coverageByMapping: provider === "bigquery" && importedBounds.length ? imported : row?.data.coverageByMapping ?? null,
      errorMessage: row?.data.errorMessage ?? null,
      nextScheduledAt: row?.data.nextScheduledAt ?? null, live: row?.data.source === "provider" && Boolean(row.data.lastSuccess),
      warnings: row?.data.warnings ?? [], segmentId: provider === "klaviyo" && row ? row.data.segmentId ?? null : null,
      ...(provider === "bigquery" ? { history: history ?? null, availableByMapping: history?.availableByMapping ?? null } : {}),
      ...(provider === "ga4" ? { ga4TotalsViaBigQuery: Boolean(imported.vw_control_center_business_daily) } : {}),
      ...(provider === "microsoft_ads" ? { bingTotalsViaBigQuery: Boolean(imported.campaign_performance_daily) } : {}),
    };
  }));
  return { items, settingsError: process.env.GROWTH_WORKSPACE_SOURCE_SETTINGS_ERROR === "true" };
}

export async function configureWorkspaceConnection(provider: WorkspaceProvider, pause: boolean) {
  if (!pause) {
    const missing = await prerequisites(provider, Boolean(await workspaceAdc()));
    if (missing.length) throw new AppError("source_not_configured", missing.join(" "), 409);
  }
  const { db } = await connection();
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('growth:workspace-live-source', 0))`);
    const sources = await tx.select().from(records).where(and(eq(records.kind, "connection"), eq(records.dataMode, "development"),
      sql`${records.data}->>'workspaceLive' = 'true'`));
    const existing = sources.find(row => row.data.provider === provider);
    if (pause && !existing) throw new AppError("not_found", "Der er endnu ingen tilsluttet kilde at sætte på pause.", 404);
    const conflict = !pause && conflicting(provider, sources);
    if (conflict) throw new AppError("source_overlap", `Sæt ${conflict.data.name} på pause før skift af datakilde. Det bevarer dine gemte målinger.`, 409);
    const segmentId = provider === "klaviyo" ? process.env.KLAVIYO_TEST_SEGMENT_ID ?? null : null;
    const config = { activated: true, paused: pause };
    if (!existing) return createInTransaction(tx, "connection", { provider, name: names[provider], workspaceLive: true, config, segmentId, status: "configured" });
    if (!pause && isRunning(existing) && existing.data.segmentId === segmentId) return existing;
    const current = existing.archivedAt ? await restoreInTransaction(tx, "connection", existing.id, existing.version) : existing;
    return patchInTransaction(tx, "connection", current.id, current.version, {
      config, segmentId, status: pause ? "paused" : "configured", errorMessage: null, nextScheduledAt: null,
    });
  });
}

export async function workspaceBigQueryActive() {
  const rows = await list("connection", { filters: { workspaceLive: true, provider: "bigquery" }, limit: 4 });
  return rows.some(isRunning);
}

export function workspaceSyncRange(asOf: string) {
  const today = localDay(asOf);
  return { from: today.subtract({ days: 30 }).toString(), to: today.subtract({ days: 1 }).toString() };
}
