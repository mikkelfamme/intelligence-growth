import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { connection } from "../db/client";
import { readMode } from "../db/config";
import { AppError } from "../db/errors";
import {
  attributionFactSchema, businessFactSchema, mediaFactSchema, publishSnapshot, searchFactSchema,
  webCampaignFactSchema,
} from "../db/facts";
import { fingerprint } from "../db/hash";
import { snapshots } from "../db/schema";
import { withIdempotency } from "../db/store";
import { workspaceGrantAccounts } from "../config/workspace";

export const observedImportBytes = 16 * 1024 * 1024;
const dayMs = 86_400_000;
const importSource = "provider_extract";
const grantAccounts = new Set(workspaceGrantAccounts);
const providers = z.enum(["google_ads", "meta", "ga4", "search_console"]);
const factsSchema = z.strictObject({
  media: z.array(mediaFactSchema.strict()).max(75_000).default([]),
  business: z.array(businessFactSchema.strict()).max(75_000).default([]),
  search: z.array(searchFactSchema.strict()).max(75_000).default([]),
  attribution: z.array(attributionFactSchema.strict()).max(75_000).default([]),
  webCampaigns: z.array(webCampaignFactSchema.strict()).max(75_000).default([]),
});
const extractSchema = z.strictObject({
  provider: providers,
  accountId: z.string().trim().min(1).max(400),
  observedAt: z.iso.datetime({ offset: true }),
  from: z.iso.date(),
  to: z.iso.date(),
  coverage: z.enum(["complete", "partial"]),
  evidence: z.string().trim().min(1).max(2000),
  facts: factsSchema,
}).refine(({ from, to }) => {
  const range = Date.parse(to) - Date.parse(from);
  return range >= 0 && range < 366 * dayMs;
}, { path: ["to"], message: "Vælg højst 366 sammenhængende dage i et udtræk." });

export const observedImportSchema = z.strictObject({
  schemaVersion: z.literal("1.0"),
  extracts: z.array(extractSchema).min(1).max(24),
});

function requirePrivateMode() {
  const mode = readMode();
  if (mode === "demo" || mode === "test") {
    throw new AppError("observed_import_private_only", "Kildeudtræk kan indlæses i det private arbejdsrum.", 409);
  }
  return mode;
}

const email = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/i;
const phoneQuery = /^(?:\+\d{1,3}[ -]?)?(?:\d[ -]?){8,12}$/;
const kindsByProvider = {
  google_ads: ["media", "attribution"],
  meta: ["media", "attribution"],
  ga4: ["business", "webCampaigns"],
  search_console: ["search"],
};

function invalid(message: string): never {
  throw new AppError("invalid_observed_extract", message, 422);
}

function prepare(extract: z.output<typeof extractSchema>) {
  const { facts } = extract;
  const rows = Object.values(facts).flat();
  if (rows.length === 0) invalid("Et udtræk skal indeholde mindst én observeret række.");
  const observedAt = new Date(extract.observedAt).toISOString();
  const knownTimezones = [...new Set(rows.flatMap(row => row.sourceTimezone && row.sourceTimezone !== "unknown" ? [row.sourceTimezone] : []))];
  if (knownTimezones.length > 1) invalid("Et udtræk skal følge én kildetidszone.");
  let observedDay: string;
  try {
    observedDay = new Intl.DateTimeFormat("en-CA", { timeZone: knownTimezones[0] ?? "UTC", dateStyle: "short" })
      .format(new Date(observedAt));
  } catch {
    invalid("Angiv en gyldig kildetidszone.");
  }
  if (Date.parse(observedAt) > Date.now() + 5 * 60_000 || extract.to >= observedDay) {
    invalid("Udtrækket skal bruge et gyldigt tidspunkt og afsluttede datoer.");
  }
  if (Object.entries(facts).some(([kind, entries]) => entries.length > 0 && !kindsByProvider[extract.provider].includes(kind))) {
    invalid("Udtrækket blander målinger fra forskellige typer datakilder.");
  }
  if (rows.some(row => row.source !== extract.provider || row.accountId !== extract.accountId || row.date < extract.from || row.date > extract.to)) {
    invalid("Alle rækker skal tilhøre udtrækkets kilde, konto og periode.");
  }
  if (rows.some(row => row.observedAt && Date.parse(row.observedAt) !== Date.parse(observedAt))) {
    invalid("Rækkernes observationstid skal svare til tidspunktet for udtrækket.");
  }
  if (email.test(extract.evidence) || rows.some(row => Object.values(row).some(value => typeof value === "string" && email.test(value))) ||
    facts.search.some(row => row.query && phoneQuery.test(row.query.trim()))) {
    invalid("Kildeudtrækket indeholder rå kontaktdata. Importér kun aggregerede målinger.");
  }
  if (facts.business.some(row => row.outcomeType !== "observed_web" ||
    row.orders !== null || row.revenue !== null || row.scans !== null || row.margin != null)) {
    invalid("GA4-målinger skal være observeret webadfærd og må ikke indeholde billetomsætning eller besøgsscans.");
  }
  if (facts.search.some(row => row.property !== extract.accountId)) {
    invalid("Search Console-rækkerne skal bruge samme ejendom som udtrækket.");
  }
  if (facts.search.some(row => (row.grain === "query" && !row.query) || (row.grain === "page" && !row.page))) {
    invalid("Målinger på side- og søgeordsniveau skal have den tilhørende side eller forespørgsel.");
  }
  if (facts.media.some(row => row.spend !== null && (!row.currency || row.currency === "UNK"))) {
    invalid("Medieforbrug kræver en oplyst kontovaluta.");
  }
  if (extract.provider === "google_ads" && facts.media.some(row =>
    (row.funding === "grant") !== grantAccounts.has(extract.accountId))) {
    invalid("Google Grants skal holdes særskilt fra kontant annonceforbrug.");
  }

  const dates = [...new Set(rows.map(row => row.date))].sort();
  const datedKinds = Object.values(facts).filter(entries => entries.length > 0).map(entries => new Set(entries.map(row => row.date)));
  const first = Date.parse(extract.from);
  const length = (Date.parse(extract.to) - first) / dayMs + 1;
  const days = Array.from({ length }, (_, index) => new Date(first + index * dayMs).toISOString().slice(0, 10));
  const missingDates = days.filter(day => datedKinds.some(datesInKind => !datesInKind.has(day)));
  const limitedRows = rows.some(row => (row.quality ?? "ok") !== "ok" || (row.coverage ?? "complete") !== "complete");
  const coverage = extract.coverage === "partial" || missingDates.length || limitedRows ? "partial" as const : "complete" as const;
  const limitedExtract = extract.coverage === "partial" && missingDates.length === 0 && !limitedRows;

  // The provider partition alone defines a row's identity at its known grain.
  // Caller-supplied ids must not silently duplicate that grain.
  function cleanRows<T extends typeof rows[number]>(group: T[]) {
    return group.map(row => ({ ...row, externalId: undefined, ...(limitedExtract ? { quality: "partial" as const, coverage: "partial" } : {}) }));
  }
  return {
    ...extract,
    observedAt,
    coverage,
    coveredFrom: dates[0],
    coveredTo: dates.at(-1)!,
    missingDates,
    facts: {
      media: cleanRows(facts.media), business: cleanRows(facts.business), search: cleanRows(facts.search),
      attribution: cleanRows(facts.attribution), webCampaigns: cleanRows(facts.webCampaigns),
    },
  };
}

function summary(row: typeof snapshots.$inferSelect) {
  return {
    source: row.source,
    accountId: row.account,
    from: row.start,
    to: row.end,
    coveredFrom: typeof row.fields.coveredFrom === "string" ? row.fields.coveredFrom : null,
    coveredTo: typeof row.fields.coveredTo === "string" ? row.fields.coveredTo : null,
    observedAt: new Date(row.observedAt).toISOString(),
    coverage: row.coverage,
    missingDates: Array.isArray(row.fields.missingDates) ? row.fields.missingDates as string[] : [],
    evidence: typeof row.fields.evidence === "string" ? row.fields.evidence : "",
    rowCount: row.rowCount,
    snapshotId: row.id,
  };
}

export async function importObservedExtracts(input: unknown) {
  requirePrivateMode();
  const parsed = observedImportSchema.safeParse(input);
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.join(".");
    throw new AppError("invalid_observed_extract", `Filens data følger ikke formatet for kildeudtræk${path ? ` (${path})` : ""}.`, 422);
  }
  const extracts = parsed.data.extracts.map(prepare);
  const sources = extracts.map(extract => `${extract.provider}:${extract.accountId}`);
  if (new Set(sources).size !== sources.length) invalid("Saml periodens rækker i ét udtræk pr. kilde og konto.");
  extracts.sort((a, b) => `${a.provider}:${a.accountId}`.localeCompare(`${b.provider}:${b.accountId}`));
  const key = fingerprint(extracts);
  const { db } = await connection();
  return db.transaction(tx => withIdempotency(tx, "observed-provider-extract", key, extracts, async () => {
    const stored = [];
    for (const extract of extracts) {
      const row = await publishSnapshot(extract.provider, {
        start: extract.from, end: extract.to, accountId: extract.accountId,
      }, extract.facts, {
        observedAt: extract.observedAt,
        coverage: extract.coverage,
        missingDates: extract.missingDates,
        preserveCompletePartitions: true,
        fields: {
          providers: [extract.provider], source: importSource, liveVerified: false,
          evidence: extract.evidence, coveredFrom: extract.coveredFrom, coveredTo: extract.coveredTo,
        },
      }, tx);
      stored.push(summary(row));
    }
    return { source: importSource, liveVerified: false, rows: stored.reduce((total, row) => total + row.rowCount, 0), extracts: stored };
  }));
}

export async function listObservedExtracts() {
  const mode = requirePrivateMode();
  const { db } = await connection();
  const rows = await db.select().from(snapshots).where(and(
    eq(snapshots.dataMode, mode), sql`${snapshots.fields}->>'source' = ${importSource}`,
  )).orderBy(desc(snapshots.observedAt), desc(snapshots.id)).limit(100);
  return { items: rows.map(summary) };
}
