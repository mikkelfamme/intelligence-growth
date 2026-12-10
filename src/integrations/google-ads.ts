import { workspaceConfig } from "../config/workspace";
import Decimal from "decimal.js";
import { z } from "zod";
import type { KeywordLanguage, KeywordMarket, PlannerIdea } from "../domain/keywords";
import { GOOGLE_ADS_SCOPE, googleAccessToken } from "./google-auth";
import { requestJson } from "./http";
import {
  SourceError, currencyCode, emptySourceFacts, failUnconfigured, normalizeCount, normalizeDecimal, normalizePlatformObservation, nowIso,
  parseSourceDate, runtimeMode, schemaError, sourceFingerprint, stableKey, type SourceConfig, type SourceRange, type SourceRuntime,
} from "./source-contract";

export const GOOGLE_ADS_API = "v26";
export const GOOGLE_ADS_RELEASE = "v26.2";
export const GOOGLE_ADS_DISCOVERY_REVISION = "20261118";
const origin = `https://googleads.googleapis.com/${GOOGLE_ADS_API}`;

const accountIdSchema = z.string().regex(/^\d{10}$/);
const resourceId = z.string().regex(/^\d{1,20}$/);
const campaignSchema = z.object({
  id: resourceId,
  name: z.string().optional(),
  advertisingChannelType: z.string(),
  status: z.string().optional(),
  campaignBudget: z.string().optional(),
});
const customerSchema = z.object({
  id: accountIdSchema,
  currencyCode: z.string().optional(),
  timeZone: z.string().optional(),
  manager: z.boolean().optional(),
});
const reportRow = z.object({
  campaign: campaignSchema,
  segments: z.object({ date: z.iso.date() }),
  metrics: z.object({
    costMicros: z.union([z.string(), z.number()]).optional(),
    impressions: z.union([z.string(), z.number()]).optional(),
    clicks: z.union([z.string(), z.number()]).optional(),
    conversions: z.union([z.string(), z.number()]).optional(),
    conversionsValue: z.union([z.string(), z.number()]).optional(),
  }).optional(),
});
const resultsSchema = z.object({
  results: z.array(z.unknown()).optional(),
  nextPageToken: z.string().optional(),
  totalResultsCount: z.union([z.string(), z.number()]).optional(),
});
const campaignBudgetRow = z.object({
  campaign: campaignSchema,
  campaignBudget: z.object({
    resourceName: z.string(),
    amountMicros: z.union([z.number(), z.string()]).optional(),
    explicitlyShared: z.boolean().optional(),
    referenceCount: z.union([z.number(), z.string()]).optional(),
  }),
});

function requestConfig(config: SourceConfig, runtime: SourceRuntime) {
  const env = runtime.env ?? process.env;
  const developerToken = env.GOOGLE_ADS_DEVELOPER_TOKEN;
  const loginCustomerId = env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
  if (!developerToken) return failUnconfigured("Google Ads developer token skal angives i serverens secretlager.");
  if (loginCustomerId && !accountIdSchema.safeParse(loginCustomerId).success) {
    return failUnconfigured("Google Ads manager-id skal være præcis 10 cifre.");
  }
  const accounts = config.googleAccounts;
  if (!accounts?.length) return failUnconfigured("Vælg mindst én Google Ads-konto i forbindelsen.");
  return { developerToken, loginCustomerId, accounts };
}

class Client {
  private requests = 0;
  private token?: string;
  readonly settings: ReturnType<typeof requestConfig>;

  constructor(private readonly config: SourceConfig, private readonly runtime: SourceRuntime) {
    this.settings = requestConfig(config, runtime);
  }

  async send(path: string, body?: Record<string, unknown>) {
    this.requests += 1;
    if (this.requests > (this.config.maxRequestsPerRun ?? 60)) {
      throw new SourceError("external_budget_reached", "Kørslen har nået loftet for Google Ads API-kald.", 429);
    }
    this.token ??= await googleAccessToken(GOOGLE_ADS_SCOPE, this.runtime);
    return await requestJson(`${origin}/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${this.token}`,
        "developer-token": this.settings.developerToken,
        ...(this.settings.loginCustomerId ? { "login-customer-id": this.settings.loginCustomerId } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, { fetch: this.runtime.fetch, signal: this.runtime.signal });
  }

  async search<T>(account: string, query: string, schema: z.ZodType<T>) {
    if (!this.settings.accounts.includes(account)) throw new SourceError("missing_scope", "Google Ads-kontoen ligger uden for forbindelsens omfang.", 403);
    const rows: T[] = [];
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    let total: number | undefined;
    do {
      const reply = await this.send(`customers/${account}/googleAds:search`, {
        query,
        searchSettings: { returnTotalResultsCount: true },
        ...(pageToken ? { pageToken } : {}),
      });
      const result = resultsSchema.safeParse(reply);
      if (!result.success) throw schemaError("Google Ads.results");
      if (result.data.totalResultsCount != null) {
        const reported = normalizeCount(result.data.totalResultsCount, "Google Ads.totalResultsCount");
        if (reported === null || (total !== undefined && total !== reported)) throw schemaError("Google Ads.totalResultsCount");
        total = reported;
      }
      for (const row of result.data.results ?? []) {
        const parsed = schema.safeParse(row);
        if (!parsed.success) throw schemaError("Google Ads.row");
        rows.push(parsed.data);
      }
      pageToken = result.data.nextPageToken;
      if (pageToken) {
        if (seenPageTokens.has(pageToken) || seenPageTokens.size >= 49) {
          throw new SourceError("incomplete_source", "Google Ads-paginering blev afbrudt, og der er ikke publiceret nye data.", 502, true);
        }
        seenPageTokens.add(pageToken);
      }
      if (rows.length > 75_000) throw new SourceError("source_response_limit", "Afgræns Google Ads-perioden og kør igen.", 413);
    } while (pageToken);
    if (total !== undefined && total !== rows.length) {
      throw new SourceError("incomplete_source", "Google Ads-rækkeantallet kunne ikke afstemmes.", 502, true);
    }
    return rows;
  }
}

async function accountDetails(client: Client, account: string) {
  const rows = await client.search(
    account,
    "SELECT customer.id, customer.currency_code, customer.time_zone, customer.manager FROM customer LIMIT 1",
    z.object({ customer: customerSchema }),
  );
  const result = rows[0]?.customer;
  if (!result || result.id !== account) throw schemaError("Google Ads.customer");
  return { ...result, currencyCode: currencyCode(result.currencyCode) };
}

export async function verifyGoogleAds(config: SourceConfig, runtime: SourceRuntime) {
  const client = new Client(config, runtime);
  const accounts = [];
  for (const id of client.settings.accounts) accounts.push(await accountDetails(client, id));
  return accounts;
}

const keywordGeographies: Record<KeywordMarket, string> = { DK: "2208", SE: "2752", DE: "2276" };
const keywordLanguageIds: Record<KeywordLanguage, string> = { da: "1009", en: "1000", sv: "1015", de: "1001" };
const keywordIdeasResponse = z.object({
  results: z.array(z.object({
    text: z.string().trim().min(1).max(200),
    keywordIdeaMetrics: z.object({
      avgMonthlySearches: z.union([z.string(), z.number()]).optional(),
      competition: z.string().optional(),
    }).optional(),
  })).max(500).optional(),
  nextPageToken: z.string().optional(),
});

export async function googleAdsKeywordIdeas(config: SourceConfig, runtime: SourceRuntime, input: {
  account: string;
  term: string;
  page?: string;
  market: KeywordMarket;
  language: KeywordLanguage;
}): Promise<{ items: PlannerIdea[]; limited: boolean }> {
  if (runtimeMode(runtime) !== "production") {
    throw new SourceError("source_not_configured", "Keyword Planner kræver en produktionsforbindelse.", 409);
  }
  const client = new Client(config, runtime);
  if (!accountIdSchema.safeParse(input.account).success || !client.settings.accounts.includes(input.account)) {
    throw new SourceError("missing_scope", "Vælg en konto, der er knyttet til Google Ads-forbindelsen.", 403);
  }
  const keywords = [input.term];
  const reply = await client.send(`customers/${input.account}:generateKeywordIdeas`, {
    language: `languageConstants/${keywordLanguageIds[input.language]}`,
    geoTargetConstants: [`geoTargetConstants/${keywordGeographies[input.market]}`],
    keywordPlanNetwork: "GOOGLE_SEARCH",
    includeAdultKeywords: false,
    pageSize: 40,
    ...(input.page ? { keywordAndUrlSeed: { keywords, url: input.page } } : { keywordSeed: { keywords } }),
  });
  const parsed = keywordIdeasResponse.safeParse(reply);
  if (!parsed.success) throw schemaError("Google Ads.keywordIdeas");
  const results = parsed.data.results ?? [];
  return {
    limited: Boolean(parsed.data.nextPageToken) || results.length > 40,
    items: results.slice(0, 40).map(({ text, keywordIdeaMetrics }) => {
      const competition = keywordIdeaMetrics?.competition;
      return {
        text,
        averageMonthlySearches: normalizeCount(keywordIdeaMetrics?.avgMonthlySearches, "Google Ads.avgMonthlySearches"),
        competition: competition === "LOW" || competition === "MEDIUM" || competition === "HIGH" ? competition : null,
      };
    }),
  };
}

export function normalizeGoogleMicros(value: string | number | undefined): string | null {
  const micros = normalizeDecimal(value, "Google Ads.costMicros");
  if (micros === null) return null;
  if (!/^-?\d{1,23}$/.test(micros) || (typeof value === "number" && !Number.isSafeInteger(value))) {
    throw schemaError("Google Ads.costMicros");
  }
  const negative = micros.startsWith("-");
  const digits = (negative ? micros.slice(1) : micros).padStart(7, "0");
  return new Decimal(`${negative ? "-" : ""}${digits.slice(0, -6)}.${digits.slice(-6)}`).toFixed();
}

export async function syncGoogleAds(config: SourceConfig, range: SourceRange, runtime: SourceRuntime) {
  const client = new Client(config, runtime);
  const facts = emptySourceFacts();
  const warnings: string[] = [];
  const grants = new Set(config.grantAccounts ?? [workspaceConfig.googleAdsGrants]);
  for (const account of client.settings.accounts) {
    const details = await accountDetails(client, account);
    if (details.manager) {
      warnings.push(`Konto ${account} er en managerkonto uden egne leveringsdata.`);
      continue;
    }
    if (!details.currencyCode || !details.timeZone) warnings.push(`Konto ${account} mangler verificeret valuta eller tidszone.`);
    const rows = await client.search(account, `
      SELECT campaign.id, campaign.name, campaign.advertising_channel_type,
        segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks,
        metrics.conversions, metrics.conversions_value
      FROM campaign WHERE segments.date BETWEEN '${range.from}' AND '${range.to}'
    `, reportRow);
    const unique = new Set<string>();
    const days = new Set<string>();
    for (const row of rows) {
      const date = parseSourceDate(row.segments.date);
      if (date < range.from || date > range.to) throw schemaError("Google Ads.date_filter");
      const externalId = stableKey("google_ads", account, "campaign", date, row.campaign.id);
      if (unique.has(externalId)) throw schemaError("Google Ads.campaign_grain");
      unique.add(externalId);
      days.add(date);
      const observedAt = nowIso(runtime);
      facts.media.push({
        source: "google_ads", externalId, accountId: account,
        campaignId: row.campaign.id, campaignName: row.campaign.name, campaignType: row.campaign.advertisingChannelType,
        date, observedAt, sourceTimezone: details.timeZone, currency: details.currencyCode,
        quality: details.currencyCode && details.timeZone ? "ok" : "partial", grain: "campaign", channel: "google_ads",
        spend: normalizeGoogleMicros(row.metrics?.costMicros),
        impressions: normalizeCount(row.metrics?.impressions, "Google Ads.impressions"),
        clicks: normalizeCount(row.metrics?.clicks, "Google Ads.clicks"),
        funding: grants.has(account) ? "grant" : "cash", clickKind: "google_ads_clicks",
      });
      if (row.metrics?.conversions !== undefined || row.metrics?.conversionsValue !== undefined) {
        facts.attribution.push({
          source: "google_ads", externalId: `${externalId}:attribution`, accountId: account, campaignId: row.campaign.id,
          date, observedAt, sourceTimezone: details.timeZone, currency: details.currencyCode,
          quality: config.attributionWindow ? "ok" : "partial", grain: "campaign",
          count: normalizePlatformObservation(row.metrics?.conversions, "Google Ads.conversions"),
          value: normalizePlatformObservation(row.metrics?.conversionsValue, "Google Ads.conversionsValue"),
          conversionAction: "google_ads.conversions", attributionWindow: config.attributionWindow ?? "ukendt",
          dateBasis: "source_segments_date",
        });
      }
    }
    const expectedDays = (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000 + 1;
    if (days.size < expectedDays) warnings.push(`Google Ads-konto ${account} returnerede ${days.size} af ${expectedDays} kalenderdatoer.`);
  }
  if (facts.attribution.length && !config.attributionWindow) warnings.push("Google Ads-attributionsvinduet er endnu ukendt.");
  return { facts, warnings };
}

export function googleAdsExclusionCapability(campaignType?: string | null) {
  if (campaignType === "PERFORMANCE_MAX") {
    return { status: "unsupported" as const, reason: "Performance Max-audiencesignaler er ikke en hård Customer Match-ekskludering." };
  }
  if (campaignType === "SEARCH") {
    return { status: "not_verified" as const, reason: "Google Ads v26 kan validere et negativt USER_LIST-kriterium. Kontrollér listeejerskab, kampagnen og Google-politik før brug." };
  }
  return { status: "unsupported" as const, reason: "Appen understøtter kun kladder for eksplicit validerede Search-kampagner." };
}

export const googleChangeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("budget"), accountId: accountIdSchema, campaignId: resourceId,
    amount: z.string().regex(/^\d{1,12}(?:\.\d{1,6})?$/),
  }),
  z.object({
    kind: z.literal("exclude_audience"), accountId: accountIdSchema, campaignId: resourceId,
    userListId: resourceId,
  }),
]);

export async function prepareGoogleChange(input: unknown, config: SourceConfig, runtime: SourceRuntime) {
  const draft = googleChangeSchema.parse(input);
  if (["demo", "test"].includes(runtimeMode(runtime))) {
    throw new SourceError("external_actions_disabled", "Direkte Google Ads-kald kræver en særskilt live-read-forbindelse.", 403);
  }
  const client = new Client(config, runtime);
  if (draft.kind === "budget") {
    const details = await accountDetails(client, draft.accountId);
    if ((config.grantAccounts ?? [workspaceConfig.googleAdsGrants]).includes(draft.accountId)) {
      throw new SourceError("unsupported_change", "Kontant budgetændring kan ikke planlægges på en Grants-konto.", 422);
    }
    const rows = await client.search(draft.accountId, `
      SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
        campaign_budget.resource_name, campaign_budget.amount_micros,
        campaign_budget.explicitly_shared, campaign_budget.reference_count
      FROM campaign WHERE campaign.id = ${draft.campaignId} LIMIT 1
    `, campaignBudgetRow);
    if (!rows[0]) throw new SourceError("source_not_found", "Kampagnen har intet læsbart budget.", 404);
    const budget = rows[0].campaignBudget;
    const prefix = `customers/${draft.accountId}/campaignBudgets/`;
    if (!budget.resourceName.startsWith(prefix) || !resourceId.safeParse(budget.resourceName.slice(prefix.length)).success) {
      throw schemaError("Google Ads.campaign_budget.resource_name");
    }
    const references = normalizeCount(budget.referenceCount, "campaign_budget.reference_count");
    if (budget.explicitlyShared || references === null || references > 1) {
      throw new SourceError("unsupported_change", "Budgettet kan være delt mellem kampagner. Vælg et entydigt, individuelt kampagnebudget.", 422);
    }
    const amount = new Decimal(draft.amount);
    if (!amount.isPositive() || amount.isZero() || !details.currencyCode) {
      throw new SourceError("validation_error", "Angiv et positivt dagsbudget i verificeret kontovaluta.");
    }
    const previous = normalizeGoogleMicros(budget.amountMicros);
    if (previous === null) throw schemaError("Google Ads.campaign_budget.amount_micros");
    return {
      provider: "google_ads",
      apiVersion: GOOGLE_ADS_API,
      state: "prepared",
      endpoint: `customers/${draft.accountId}/campaignBudgets:mutate`,
      campaign: rows[0].campaign,
      diff: { before: previous, after: amount.toFixed(), currency: details.currencyCode, basis: "day" },
      payload: {
        operations: [{
          updateMask: "amountMicros",
          update: { resourceName: budget.resourceName, amountMicros: amount.times(1_000_000).toFixed(0) },
        }],
        validateOnly: true,
      },
    };
  }

  const campaigns = await client.search(draft.accountId, `
    SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type
    FROM campaign WHERE campaign.id = ${draft.campaignId} LIMIT 1
  `, z.object({ campaign: campaignSchema }));
  if (!campaigns[0]) throw new SourceError("source_not_found", "Kampagnen kunne ikke læses.", 404);
  const capability = googleAdsExclusionCapability(campaigns[0].campaign.advertisingChannelType);
  if (capability.status === "unsupported") throw new SourceError("unsupported_change", capability.reason, 422);
  const lists = await client.search(
    draft.accountId,
    `SELECT user_list.id, user_list.resource_name, user_list.eligible_for_search, user_list.access_reason
     FROM user_list WHERE user_list.id = ${draft.userListId} LIMIT 1`,
    z.object({
      userList: z.object({
        id: resourceId, resourceName: z.string(), eligibleForSearch: z.boolean().optional(), accessReason: z.string().optional(),
      }),
    }),
  );
  const expectedList = `customers/${draft.accountId}/userLists/${draft.userListId}`;
  if (lists[0]?.userList.resourceName !== expectedList || !lists[0]?.userList.eligibleForSearch) {
    throw new SourceError("unsupported_change", "Den valgte Customer Match-liste er ikke bekræftet anvendelig i Search på kontoen.", 422);
  }
  return {
    provider: "google_ads", apiVersion: GOOGLE_ADS_API, state: "prepared",
    endpoint: `customers/${draft.accountId}/campaignCriteria:mutate`, capability,
    campaign: campaigns[0].campaign,
    diff: { addExcludedUserList: expectedList },
    payload: {
      operations: [{
        create: { campaign: `customers/${draft.accountId}/campaigns/${draft.campaignId}`, negative: true, userList: { userList: expectedList } },
      }],
      validateOnly: true,
    },
  };
}

export type GooglePreparedChange = Awaited<ReturnType<typeof prepareGoogleChange>>;

export function googleChangeDigest(change: GooglePreparedChange) {
  return sourceFingerprint([GOOGLE_ADS_API, change.endpoint, change.diff, change.payload]);
}

const mutationResponse = z.object({
  results: z.array(z.object({ resourceName: z.string() })).optional(),
});

async function exclusionExists(draft: Extract<z.infer<typeof googleChangeSchema>, { kind: "exclude_audience" }>, client: Client) {
  const audience = `customers/${draft.accountId}/userLists/${draft.userListId}`;
  const rows = await client.search(draft.accountId, `
    SELECT campaign_criterion.resource_name, campaign_criterion.negative,
      campaign_criterion.user_list.user_list, campaign_criterion.status
    FROM campaign_criterion
    WHERE campaign.id = ${draft.campaignId}
      AND campaign_criterion.negative = TRUE
      AND campaign_criterion.status != 'REMOVED'
      AND campaign_criterion.type = 'USER_LIST'
  `, z.object({
    campaignCriterion: z.object({
      resourceName: z.string(),
      negative: z.boolean().optional(),
      userList: z.object({ userList: z.string() }).optional(),
    }),
  }));
  return rows.some(({ campaignCriterion }) => campaignCriterion.negative && campaignCriterion.userList?.userList === audience);
}

export async function reconcileGoogleChange(
  input: unknown,
  config: SourceConfig,
  runtime: SourceRuntime,
) {
  const draft = googleChangeSchema.parse(input);
  if (runtimeMode(runtime) !== "production") {
    throw new SourceError("external_actions_disabled", "Afstemning sker kun i en autoriseret produktionsforbindelse.", 403);
  }
  const matching = draft.kind === "budget"
    ? await prepareGoogleChange(draft, config, runtime).then((current) => "before" in current.diff && current.diff.before === current.diff.after)
    : await exclusionExists(draft, new Client(config, runtime));
  return {
    state: matching ? "target_state_observed" as const : "external_result_unknown" as const,
    observedAt: nowIso(runtime),
  };
}

export interface GoogleChangeApproval {
  expectedDigest: string;
  actorId: string;
  intent: "validate" | "activate";
  // The caller obtains this from its locked operation record, never a browser field.
  operationState: "ready" | "external_result_unknown" | "verified";
}

export async function executeGoogleChange(
  input: unknown,
  config: SourceConfig,
  runtime: SourceRuntime,
  approval: GoogleChangeApproval,
) {
  if (runtimeMode(runtime) !== "production" || (runtime.env ?? process.env).LIVE_EXTERNAL_ACTIONS !== "true") {
    throw new SourceError("external_actions_disabled", "Eksterne Google Ads-ændringer er slået fra.", 403);
  }
  if (approval.operationState !== "ready") {
    throw new SourceError("external_result_unknown", "Afstem sidst kendte eksterne status før et nyt forsøg.", 409);
  }
  if (!approval.actorId || !/^[a-f0-9]{64}$/.test(approval.expectedDigest)) {
    throw new SourceError("approval_required", "Godkend ændringen fra den autoriserede ejer og den viste ændringsoversigt.", 409);
  }
  const draft = googleChangeSchema.parse(input);
  const prepared = await prepareGoogleChange(draft, config, runtime);
  if (googleChangeDigest(prepared) !== approval.expectedDigest) {
    throw new SourceError("external_conflict", "Google Ads-tilstanden ændrede sig efter forhåndsvisningen.", 409);
  }
  const client = new Client(config, runtime);
  const validateOnly = approval.intent === "validate";
  if (draft.kind === "exclude_audience" && await exclusionExists(draft, client)) {
    return { state: "target_state_observed" as const, checkedAt: nowIso(runtime), resources: [] };
  }
  let output: unknown;
  try {
    output = await client.send(prepared.endpoint, { ...prepared.payload, validateOnly });
  } catch (error) {
    if (!validateOnly && error instanceof SourceError && [
      "source_timeout", "source_unavailable", "cancelled", "schema_changed", "source_response_limit",
    ].includes(error.code)) {
      // A lost response cannot prove that the provider rejected the mutation.
      return { state: "external_result_unknown" as const, checkedAt: nowIso(runtime), resources: [] };
    }
    throw error;
  }
  const receipt = mutationResponse.safeParse(output);
  if (!receipt.success || (!validateOnly && receipt.data.results?.length !== 1)) {
    return { state: "external_result_unknown" as const, checkedAt: nowIso(runtime), resources: [] };
  }
  if (validateOnly) return { state: "validated" as const, checkedAt: nowIso(runtime), resources: [] };
  const resources = receipt.data.results?.map(({ resourceName }) => resourceName) ?? [];
  try {
    const confirmation = await reconcileGoogleChange(draft, config, runtime);
    return { state: confirmation.state, checkedAt: confirmation.observedAt, resources };
  } catch {
    return { state: "external_result_unknown" as const, checkedAt: nowIso(runtime), resources };
  }
}
