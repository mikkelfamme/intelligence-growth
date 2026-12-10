import { z } from "zod";
import { requestJson, retryDelay } from "./http";
import {
  SourceError, currencyCode, dateCount, emptySourceFacts, failUnconfigured, normalizeCount,
  normalizeDecimal, normalizePlatformObservation, nowIso, schemaError, stableKey, type SourceConfig, type SourceRange, type SourceRuntime,
} from "./source-contract";

export const META_API = "v27.0";
const origin = `https://graph.facebook.com/${META_API}`;
const actionSchema = z.object({ action_type: z.string(), value: z.union([z.string(), z.number()]) });
const insightSchema = z.object({
  date_start: z.iso.date(),
  date_stop: z.iso.date(),
  campaign_id: z.string().regex(/^\d{1,24}$/),
  campaign_name: z.string().optional(),
  account_currency: z.string().optional(),
  spend: z.union([z.string(), z.number()]).optional(),
  impressions: z.union([z.string(), z.number()]).optional(),
  clicks: z.union([z.string(), z.number()]).optional(),
  reach: z.union([z.string(), z.number()]).optional(),
  actions: z.array(actionSchema).optional(),
  action_values: z.array(actionSchema).optional(),
});
const pageSchema = z.object({
  data: z.array(insightSchema),
  paging: z.object({ next: z.string().optional(), cursors: z.object({ after: z.string().optional() }).optional() }).optional(),
});
const metaErrorSchema = z.object({ error: z.object({ code: z.number().int() }) });
function classifyMetaError(payload: unknown, response: Response) {
  const parsed = metaErrorSchema.safeParse(payload);
  if (!parsed.success) return undefined;
  const { code } = parsed.data.error;
  if (code === 102 || code === 190) return new SourceError("invalid_credentials", "Meta afviste adgangstokenen.", 401);
  if (code === 10 || code === 200 || code === 294) return new SourceError("missing_scope", "Meta gav ikke adgang til den valgte annoncekonto.", 403);
  if ([4, 17, 32, 613, 80004].includes(code)) {
    return new SourceError("rate_limited", "Meta har midlertidigt begrænset antallet af kald.", 429, true, retryDelay(response.headers.get("retry-after")));
  }
  return undefined;
}

const accountSchema = z.object({
  account_id: z.string().regex(/^\d{5,24}$/),
  currency: z.string().optional(),
  timezone_name: z.string().optional(),
  account_status: z.number().optional(),
});

class Client {
  readonly id: string;
  private readonly token: string;
  private requests = 0;
  constructor(private readonly config: SourceConfig, private readonly runtime: SourceRuntime) {
    this.id = config.metaAccount?.replace(/^act_/, "") ?? "";
    const token = (runtime.env ?? process.env).META_ACCESS_TOKEN;
    if (!/^[0-9]{5,24}$/.test(this.id) || !token) {
      throw new SourceError("source_not_configured", "Angiv Meta-annoncekonto og et serverbaseret token med ads_read.", 409);
    }
    this.token = token;
  }

  async get(path: "" | "/insights", parameters: Record<string, string>) {
    this.requests += 1;
    if (this.requests > (this.config.maxRequestsPerRun ?? 45)) {
      throw new SourceError("external_budget_reached", "Kørslen har nået loftet for Meta API-kald.", 429);
    }
    const url = new URL(`${origin}/act_${this.id}${path}`);
    url.search = new URLSearchParams(parameters).toString();
    return await requestJson(url, { headers: { authorization: `Bearer ${this.token}` } }, {
      fetch: this.runtime.fetch, signal: this.runtime.signal, classifyError: classifyMetaError,
    });
  }

  async account() {
    const response = await this.get("", { fields: "account_id,currency,timezone_name,account_status" });
    const result = accountSchema.safeParse(response);
    if (!result.success || result.data.account_id !== this.id) throw schemaError("Meta.ad_account");
    return { ...result.data, currency: currencyCode(result.data.currency) };
  }
}

export async function verifyMeta(config: SourceConfig, runtime: SourceRuntime) {
  return await new Client(config, runtime).account();
}

function checkedAction(rows: Array<z.infer<typeof actionSchema>> | undefined, key: string) {
  const matches = rows?.filter((row) => row.action_type === key) ?? [];
  if (matches.length > 1) throw schemaError("Meta.action_type");
  return normalizePlatformObservation(matches[0]?.value, `Meta.${key}`);
}

export async function syncMeta(config: SourceConfig, range: SourceRange, runtime: SourceRuntime) {
  const client = new Client(config, runtime);
  const account = await client.account();
  const facts = emptySourceFacts();
  const days = new Set<string>();
  const unique = new Set<string>();
  const cursors = new Set<string>();
  const action = config.metaAction ?? "offsite_conversion.fb_pixel_purchase";
  const observedAt = nowIso(runtime);
  const warnings: string[] = [];
  const params = {
    fields: "date_start,date_stop,campaign_id,campaign_name,account_currency,spend,impressions,clicks,actions,action_values",
    level: "campaign",
    time_increment: "1",
    time_range: JSON.stringify({ since: range.from, until: range.to }),
    use_unified_attribution_setting: "true",
    action_report_time: "impression",
    limit: "500",
  };
  let after: string | undefined;
  do {
    const reply = pageSchema.safeParse(await client.get("/insights", { ...params, ...(after ? { after } : {}) }));
    if (!reply.success) throw schemaError("Meta.insights");
    for (const row of reply.data.data) {
      const date = row.date_start;
      if (date !== row.date_stop || date < range.from || date > range.to) throw schemaError("Meta.date_grain");
      const currency = currencyCode(row.account_currency) ?? account.currency;
      if (currency && account.currency && currency !== account.currency) throw schemaError("Meta.account_currency");
      const externalId = stableKey("meta", client.id, "campaign", date, row.campaign_id);
      if (unique.has(externalId)) throw schemaError("Meta.campaign_grain");
      unique.add(externalId);
      days.add(date);
      const spend = normalizeDecimal(row.spend, "Meta.spend");
      const impressions = normalizeCount(row.impressions, "Meta.impressions");
      const clicks = normalizeCount(row.clicks, "Meta.clicks");
      facts.media.push({
        source: "meta", accountId: client.id, externalId, observedAt, date,
        sourceTimezone: account.timezone_name, quality: currency && spend !== null && (impressions !== null) && (clicks !== null) ? "ok" : "partial",
        campaignId: row.campaign_id, campaignName: row.campaign_name, channel: "meta",
        spend, currency, impressions, clicks, clickKind: "meta_all_clicks", funding: "cash", grain: "campaign",
      });
      const count = checkedAction(row.actions, action);
      const value = checkedAction(row.action_values, action);
      if (count === null && value === null) continue;
      facts.attribution.push({
        source: "meta", accountId: client.id, externalId: `${externalId}:attribution`, observedAt, date,
        sourceTimezone: account.timezone_name, quality: "partial", campaignId: row.campaign_id,
        grain: "campaign", conversionAction: action, attributionWindow: "unified_ad_set_window",
        dateBasis: "impression", count, value, currency,
      });
    }
    after = undefined;
    if (reply.data.paging?.next) {
      // Construct the next URL from the pinned origin and cursor. The API's next link may contain a token.
      const cursor = reply.data.paging.cursors?.after;
      if (!cursor || cursors.has(cursor) || cursors.size >= 39) {
        throw new SourceError("incomplete_source", "Meta returnerede ufuldstændig paginering.", 502, true);
      }
      after = cursor;
      cursors.add(cursor);
    }
    if (facts.media.length > 50_000) throw new SourceError("source_response_limit", "Afgræns Meta-perioden og kør igen.", 413);
  } while (after);
  if (days.size < dateCount(range)) warnings.push(`Meta returnerede ${days.size} af ${dateCount(range)} kalenderdatoer.`);
  if (facts.attribution.length) warnings.push("Meta-resultater følger annoncesættenes tilskrivningsvinduer. De må sammenlignes, når vinduerne er afstemt.");
  if (!account.timezone_name || !account.currency) warnings.push("Meta mangler verificeret valuta eller tidszone.");
  return { facts, warnings };
}

export function prepareMetaExclusion(input: unknown) {
  const result = z.object({
    accountId: z.string().regex(/^(act_)?\d{5,24}$/),
    adSetId: z.string().regex(/^\d{5,24}$/),
    customAudienceId: z.string().regex(/^\d{5,24}$/),
    verifiedAdSetOwnedByAccount: z.boolean(),
  }).parse(input);
  if (!result.verifiedAdSetOwnedByAccount) {
    throw new SourceError("unsupported_change", "Knyt det dokumenterede annoncesæt og den bekræftede Custom Audience til kontoen først.", 422);
  }
  return {
    provider: "meta",
    apiVersion: META_API,
    state: "prepared",
    accountId: result.accountId,
    adSetId: result.adSetId,
    diff: { includeInExcludedCustomAudiences: result.customAudienceId },
    requiredScope: "ads_management",
    instruction: "Læs eksisterende targeting og sammenflet ekskluderinger. Valider annoncesættets aktuelle muligheder og version før aktivering.",
  };
}

export function requireMetaToken(runtime: SourceRuntime) {
  const token = (runtime.env ?? process.env).META_ACCESS_TOKEN;
  if (!token) return failUnconfigured("Serveren skal have en Meta-adgangstoken med ads_read.");
  return token;
}
