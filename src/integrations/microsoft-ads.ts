import { setTimeout as delay } from "node:timers/promises";
import { crc32, inflateRawSync } from "node:zlib";
import { parse as parseCsv } from "csv-parse/sync";
import { z } from "zod";
import { requestJson, retryDelay } from "./http";
import {
  SourceError, currencyCode, dateRangeSchema, emptySourceFacts, failUnconfigured, normalizeCount,
  normalizeDecimal, normalizePlatformObservation, nowIso, parseSourceDate, schemaError, stableKey,
  type SourceConfig, type SourceRange, type SourceRuntime,
} from "./source-contract";

export const MICROSOFT_ADS_API = "v13";
export const MICROSOFT_ADS_SCOPE = "https://ads.microsoft.com/msads.manage";
const oauthUrl = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const reportingHost = "reporting.api.bingads.microsoft.com";
const reportUrl = `https://${reportingHost}/Reporting/${MICROSOFT_ADS_API}/GenerateReport`;
const accountUrl = `https://clientcenter.api.bingads.microsoft.com/CustomerManagement/${MICROSOFT_ADS_API}/Account/Query`;
const reportingTimezone = "UTC";
const maxArchiveBytes = 8 * 1024 * 1024;
const maxReportBytes = 16 * 1024 * 1024;
const maxRows = 75_000;
const maxHeaderRows = 16;
const provider = "microsoft_ads";

const idSchema = z.union([
  z.string().regex(/^[1-9]\d{0,18}$/),
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
]).transform(String);
const accountSchema = z.object({ Account: z.object({
  Id: idSchema,
  CurrencyCode: z.string().regex(/^[A-Z]{3}$/),
  TimeZone: z.string().regex(/^[A-Za-z]{1,80}$/).nullish(),
  ParentCustomerId: idSchema.nullish(),
}) });
const tokenSchema = z.object({ access_token: z.string().regex(/^\S{1,16384}$/) });
const ticketSchema = z.object({ ReportRequestId: z.string().min(1).max(40) });
const pollSchema = z.object({ ReportRequestStatus: z.object({
  Status: z.enum(["Pending", "Success", "Error"]),
  ReportDownloadUrl: z.string().min(1).max(4096).nullish(),
}) });
const errorCodes = z.array(z.object({ Code: z.coerce.number() })).max(40).optional();
const errorSchema = z.object({
  error: z.string().optional(), OperationErrors: errorCodes, AdApiErrors: errorCodes,
});
const columns = [
  "TimePeriod", "AccountId", "CampaignId", "CampaignName", "CampaignType", "CurrencyCode",
  "Impressions", "Clicks", "Spend", "ConversionsQualified", "Revenue",
] as const;

function incompleteReport() {
  return new SourceError("incomplete_source", "Microsoft Advertising har endnu ikke en komplet rapport for perioden.", 502, true, 60_000);
}

function classifyMicrosoftError(payload: unknown, response: Response) {
  const error = errorSchema.safeParse(payload);
  if (!error.success) return undefined;
  const codes = [...(error.data.OperationErrors ?? []), ...(error.data.AdApiErrors ?? [])].map(({ Code }) => Code);
  if (["invalid_grant", "invalid_client", "interaction_required"].includes(error.data.error ?? "") ||
    codes.some((code) => [105, 109, 120].includes(code))) {
    return new SourceError("invalid_credentials", "Microsoft Advertising afviste login eller adgangsnøgle.", 401);
  }
  if (["invalid_scope", "consent_required"].includes(error.data.error ?? "") || codes.some((code) => [106, 2003].includes(code))) {
    return new SourceError("missing_scope", "Microsoft Advertising gav ikke adgang til den valgte annoncekonto.", 403);
  }
  if (codes.includes(117)) {
    return new SourceError("rate_limited", "Microsoft Advertising har midlertidigt begrænset antallet af kald.", 429, true,
      retryDelay(response.headers.get("retry-after")) ?? 60_000);
  }
  if (codes.includes(2004)) return incompleteReport();
  return undefined;
}

class Client {
  readonly accountId: string;
  private readonly customerId: string;
  private readonly developerToken: string;
  private readonly tokenForm: URLSearchParams;
  private accessToken?: string;
  private requests = 0;

  constructor(private readonly config: SourceConfig, private readonly runtime: SourceRuntime) {
    const account = idSchema.safeParse(config.microsoftAdsAccount);
    const customer = idSchema.safeParse(config.microsoftAdsCustomer);
    const env = runtime.env ?? process.env;
    const clientId = env.MICROSOFT_ADS_CLIENT_ID;
    const refreshToken = env.MICROSOFT_ADS_REFRESH_TOKEN;
    const developerToken = env.MICROSOFT_ADS_DEVELOPER_TOKEN;
    if (!account.success || !customer.success || !clientId || !refreshToken || !developerToken) {
      failUnconfigured("Angiv konto-id, manager-id, Microsoft OAuth og developer-token til arbejdsrummet.");
    }
    this.accountId = account.data;
    this.customerId = customer.data;
    this.developerToken = developerToken;
    this.tokenForm = new URLSearchParams({
      client_id: clientId, scope: `${MICROSOFT_ADS_SCOPE} offline_access`,
      grant_type: "refresh_token", refresh_token: refreshToken,
    });
    if (env.MICROSOFT_ADS_CLIENT_SECRET) this.tokenForm.set("client_secret", env.MICROSOFT_ADS_CLIENT_SECRET);
  }

  private reserveRequest() {
    this.requests += 1;
    if (this.requests > (this.config.maxRequestsPerRun ?? 45)) {
      throw new SourceError("external_budget_reached", "Kørslen har nået loftet for Microsoft Advertising API-kald.", 429);
    }
  }

  private json(url: string, init: RequestInit) {
    this.reserveRequest();
    return requestJson(url, { ...init, method: "POST" }, {
      fetch: this.runtime.fetch, signal: this.runtime.signal, maxResponseBytes: 256 * 1024,
      timeoutMs: 12_000, classifyError: classifyMicrosoftError,
    });
  }

  private async token() {
    if (this.accessToken) return this.accessToken;
    const raw = await this.json(oauthUrl, {
      body: this.tokenForm, headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    const token = tokenSchema.safeParse(raw);
    if (!token.success) throw schemaError("Microsoft Advertising OAuth");
    this.accessToken = token.data.access_token;
    return this.accessToken;
  }

  private async post(url: string, body: object, scope = false) {
    const authorization = `Bearer ${await this.token()}`;
    return this.json(url, {
      headers: {
        authorization, "content-type": "application/json", DeveloperToken: this.developerToken,
        ...(scope ? { CustomerAccountId: this.accountId, CustomerId: this.customerId } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async account() {
    const payload = await this.post(accountUrl, { AccountId: this.accountId });
    const verified = accountSchema.safeParse(payload);
    if (!verified.success || verified.data.Account.Id !== this.accountId) throw schemaError("Microsoft Advertising-konto");
    const account = verified.data.Account;
    return {
      accountId: account.Id, currency: account.CurrencyCode, accountTimezone: account.TimeZone ?? undefined,
      sourceTimezone: reportingTimezone, parentCustomerId: account.ParentCustomerId ?? undefined,
    };
  }

  async report(range: SourceRange) {
    const payload = await this.post(`${reportUrl}/Submit`, { ReportRequest: {
      Type: "CampaignPerformanceReportRequest", Aggregation: "Daily", Format: "Csv", FormatVersion: "2.0",
      ExcludeColumnHeaders: false, ExcludeReportFooter: true, ExcludeReportHeader: false,
      ReportName: "Intelligence Growth", ReturnOnlyCompleteData: true,
      Columns: columns, Scope: { AccountIds: [this.accountId] },
      Time: {
        CustomDateRangeStart: reportDate(range.from), CustomDateRangeEnd: reportDate(range.to),
        ReportTimeZone: "BrusselsCopenhagenMadridParis",
      },
    } }, true);
    const ticket = ticketSchema.safeParse(payload);
    if (!ticket.success) throw schemaError("Microsoft Advertising-rapportjob");

    for (let attempt = 0; attempt < 16; attempt += 1) {
      const raw = await this.post(`${reportUrl}/Poll`, ticket.data, true);
      const poll = pollSchema.safeParse(raw);
      if (!poll.success) throw schemaError("Microsoft Advertising-rapportstatus");
      const { Status, ReportDownloadUrl } = poll.data.ReportRequestStatus;
      if (Status === "Error") throw new SourceError("report_failed", "Microsoft Advertising kunne ikke danne rapporten.", 502);
      if (Status === "Success") return ReportDownloadUrl ? this.download(ReportDownloadUrl) : null;
      if (attempt < 15) {
        await delay(2500, undefined, { signal: this.runtime.signal }).catch(() => {
          throw new SourceError("cancelled", "Rapportkørslen blev afbrudt.", 409);
        });
      }
    }
    throw new SourceError("report_pending", "Microsoft Advertising behandler stadig rapporten.", 504, true, 60_000);
  }

  private async download(rawUrl: string) {
    const target = allowedDownloadUrl(rawUrl);
    this.reserveRequest();
    const timeout = AbortSignal.timeout(20_000);
    const signal = this.runtime.signal ? AbortSignal.any([this.runtime.signal, timeout]) : timeout;
    try {
      const response = await (this.runtime.fetch ?? fetch)(target, {
        redirect: "error", signal, headers: { accept: "application/zip, application/octet-stream" },
      });
      if (response.status !== 200 || response.redirected) {
        await response.body?.cancel();
        if (response.status === 429) {
          throw new SourceError("rate_limited", "Rapportlageret har midlertidigt begrænset antallet af kald.", 429, true,
            retryDelay(response.headers.get("retry-after")));
        }
        throw new SourceError("source_unavailable", "Microsofts rapportfil kunne ikke hentes.", 502, true);
      }
      return reportText(await readArchive(response));
    } catch (error) {
      if (error instanceof SourceError) throw error;
      if (this.runtime.signal?.aborted) throw new SourceError("cancelled", "Rapportdownload blev afbrudt.", 409);
      if (timeout.aborted) throw new SourceError("source_timeout", "Microsofts rapportdownload tog for lang tid.", 504, true);
      throw new SourceError("source_unavailable", "Microsofts rapportfil kunne ikke hentes.", 502, true);
    }
  }
}

function reportDate(value: string) {
  const [Year, Month, Day] = value.split("-").map(Number);
  return { Year, Month, Day };
}

function allowedDownloadUrl(raw: string) {
  const invalid = () => new SourceError("report_download_not_allowed", "Rapporten pegede på et ukendt Microsoft-downloadsted.", 502);
  const target = URL.parse(raw);
  if (!target || target.protocol !== "https:" || target.port || target.username || target.password || target.hash) throw invalid();
  // The authenticated Reporting API can send a short-lived Azure Blob Storage URL.
  const azureBlob = /^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(target.hostname);
  if (target.hostname !== reportingHost && !azureBlob) throw invalid();
  return target;
}

const tooLarge = () => new SourceError("source_response_limit", "Microsoft Advertising-rapporten er for stor. Vælg en kortere periode.", 413);

async function readArchive(response: Response) {
  if (!response.body) throw schemaError("Microsoft Advertising-rapportfil");
  if (Number(response.headers.get("content-length")) > maxArchiveBytes) {
    await response.body.cancel();
    throw tooLarge();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxArchiveBytes) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}

function reportText(archive: Buffer) {
  const invalid = () => schemaError("Microsoft Advertising ZIP");
  // Reporting returns one ordinary ZIP entry. Read its central directory, then
  // decompress in memory under a hard limit. Never create an archive-supplied path.
  const footer = archive.length - 22;
  if (footer < 0 || archive.readUInt32LE(footer) !== 0x06054b50 ||
    archive.readUInt32LE(footer + 4) !== 0 || archive.readUInt16LE(footer + 8) !== 1 ||
    archive.readUInt16LE(footer + 10) !== 1 || archive.readUInt16LE(footer + 20) !== 0) throw invalid();
  const directory = archive.readUInt32LE(footer + 16);
  if (directory < 30 || directory + 46 > footer || directory + archive.readUInt32LE(footer + 12) !== footer ||
    archive.readUInt32LE(directory) !== 0x02014b50) throw invalid();

  const flags = archive.readUInt16LE(directory + 8);
  const method = archive.readUInt16LE(directory + 10);
  const checksum = archive.readUInt32LE(directory + 16);
  const compressedSize = archive.readUInt32LE(directory + 20);
  const size = archive.readUInt32LE(directory + 24);
  const nameSize = archive.readUInt16LE(directory + 28);
  const extraSize = archive.readUInt16LE(directory + 30);
  const commentSize = archive.readUInt16LE(directory + 32);
  if (size > maxReportBytes) throw tooLarge();
  if ((flags & ~0x080e) !== 0 || ![0, 8].includes(method) || !nameSize ||
    directory + 46 + nameSize + extraSize + commentSize !== footer || archive.readUInt32LE(directory + 42) !== 0 ||
    archive.readUInt32LE(0) !== 0x04034b50 || archive.readUInt16LE(6) !== flags || archive.readUInt16LE(8) !== method ||
    archive.readUInt16LE(26) !== nameSize) throw invalid();
  const offset = 30 + nameSize + archive.readUInt16LE(28);
  if (offset + compressedSize > directory ||
    !archive.subarray(30, 30 + nameSize).equals(archive.subarray(directory + 46, directory + 46 + nameSize))) throw invalid();

  try {
    const content = archive.subarray(offset, offset + compressedSize);
    const bytes = method === 0 ? content : inflateRawSync(content, { maxOutputLength: maxReportBytes });
    if (bytes.length !== size || crc32(bytes) !== checksum) throw invalid();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE") throw tooLarge();
    throw invalid();
  }
}

function reportRows(text: string) {
  let records: string[][];
  try {
    records = parseCsv(text, {
      bom: true, max_record_size: 8192, relax_column_count: true, skip_empty_lines: true,
      to: maxRows + maxHeaderRows + 2,
    });
  } catch {
    throw schemaError("Microsoft Advertising CSV");
  }
  if (records.length >= maxRows + maxHeaderRows + 2) throw tooLarge();
  const header = records.findIndex((row) => row.length === columns.length);
  if (header < 0 || header > maxHeaderRows || !columns.every((name) => records[header].includes(name))) {
    throw schemaError("Microsoft Advertising-rapportkolonner");
  }
  const metadata = new Map<string, string>();
  for (const row of records.slice(0, header)) {
    const split = row[0]?.indexOf(":") ?? -1;
    if (row.length !== 1 || split < 1) throw schemaError("Microsoft Advertising-rapporthoved");
    const key = row[0].slice(0, split);
    if (metadata.has(key)) throw schemaError("Microsoft Advertising-rapporthoved");
    metadata.set(key, row[0].slice(split + 1).trim());
  }
  const incomplete = metadata.get("Potential Incomplete Data")?.toLowerCase();
  if (incomplete === "true") throw incompleteReport();
  const count = metadata.get("Rows");
  if (incomplete !== "false" || metadata.get("Report Aggregation") !== "Daily" || !count || !/^\d+$/.test(count)) {
    throw schemaError("Microsoft Advertising-rapporthoved");
  }
  if (Number(count) > maxRows) throw tooLarge();
  const body = records.slice(header + 1);
  if (body.length !== Number(count) || body.some((row) => row.length !== columns.length)) throw incompleteReport();
  const headerFields = records[header];
  return body.map((row) => Object.fromEntries(headerFields.map((field, index) => [field, row[index]])));
}

function metric(value: string) {
  const field = value.trim();
  return field === "" || field === "--" ? null : field;
}

export async function verifyMicrosoftAds(config: SourceConfig, runtime: SourceRuntime) {
  return await new Client(config, runtime).account();
}

export async function syncMicrosoftAds(config: SourceConfig, inputRange: SourceRange, runtime: SourceRuntime) {
  const range = dateRangeSchema.parse(inputRange);
  const client = new Client(config, runtime);
  const account = await client.account();
  const report = await client.report(range);
  const facts = emptySourceFacts();
  const warnings: string[] = [];
  if (report === null) return { facts, warnings: ["Microsoft Advertising returnerede ingen kampagnedata for perioden."] };
  const observedAt = nowIso(runtime);
  const seen = new Set<string>();
  for (const row of reportRows(report)) {
    const date = parseSourceDate(row.TimePeriod);
    const campaignId = idSchema.safeParse(row.CampaignId);
    const currency = currencyCode(row.CurrencyCode);
    if (!campaignId.success || row.AccountId !== account.accountId || currency !== account.currency || date < range.from || date > range.to ||
      !row.CampaignName || row.CampaignName.length > 400 || row.CampaignType.length > 400) {
      throw schemaError("Microsoft Advertising-kampagnerække");
    }
    const externalId = stableKey(provider, account.accountId, "campaign", date, campaignId.data);
    if (seen.has(externalId)) throw new SourceError("duplicate_source_grain", "Microsoft Advertising-rapporten gentog en kampagne på samme dag.", 422);
    seen.add(externalId);
    const spend = normalizeDecimal(metric(row.Spend), "Microsoft Advertising Spend");
    const impressions = normalizeCount(metric(row.Impressions), "Microsoft Advertising Impressions");
    const clicks = normalizeCount(metric(row.Clicks), "Microsoft Advertising Clicks");
    const common = {
      source: provider, accountId: account.accountId, date, observedAt, sourceTimezone: reportingTimezone,
      grain: "campaign" as const, currency, campaignId: campaignId.data,
    };
    facts.media.push({
      ...common, externalId, quality: spend === null || impressions === null || clicks === null ? "partial" : "ok",
      campaignName: row.CampaignName, campaignType: row.CampaignType || undefined,
      channel: provider, spend, impressions, clicks, funding: "cash", clickKind: "microsoft_ads_clicks",
    });
    const count = normalizePlatformObservation(metric(row.ConversionsQualified), "Microsoft Advertising ConversionsQualified");
    const value = normalizePlatformObservation(metric(row.Revenue), "Microsoft Advertising Revenue");
    if (count !== null || value !== null) facts.attribution.push({
      ...common, externalId: `${externalId}:attribution`, quality: "partial", count, value,
      conversionAction: "microsoft_ads.conversions_qualified", attributionWindow: "ukendt", dateBasis: "microsoft_ads_report_utc_day",
    });
  }
  if (facts.media.some(({ quality }) => quality === "partial")) warnings.push("Microsoft Advertising-rapporten mangler enkelte forbrugs- eller leveringstal.");
  return { facts, warnings };
}
