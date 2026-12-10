import { connection } from "../db/client";
import type { DataMode } from "../db/config";
import { readSearch } from "../db/facts";
import { fingerprint } from "../db/hash";
import { create, createInTransaction, getInTransaction, list, patchInTransaction, withIdempotency, type RecordData } from "../db/store";
import { seoCheckLabel, seoCheckSchema, type SeoCheckType } from "../domain/seo-checks";
import { parseAllowedUrl, type PageCheckResult } from "../integrations/seo";
import { AppError, appAsOf, localDay } from "./contracts";
import { observePageHttp, observePageIndex } from "./sources-service";

export async function refreshSeoReminders(mode: string) {
  const today = localDay(appAsOf(mode)).toString();
  const [checks, actions] = await Promise.all([
    list("seo_check", { filters: { status: "planned" }, limit: 5000 }),
    list("action", { filters: { rule: "seo_check_due" }, includeArchived: true, limit: 5000 }),
  ]);
  const existing = new Map(actions.map((action) => [action.data.signalKey, action]));
  const active = new Set<string>();
  for (const row of checks) {
    const parsed = seoCheckSchema.safeParse(row.data);
    if (!parsed.success || parsed.data.scheduledDate > today) continue;
    const check = parsed.data;
    const key = fingerprint(["seo_check_due", row.id, check.scheduledDate, check.taskType, check.url]);
    const action = existing.get(key) ?? await create("action", {
      title: check.name, description: "Du har et planlagt tjek af siden.", recommendation: "Åbn påmindelsen for at tjekke siden eller vælge en ny dato.",
      rule: "seo_check_due", signalKey: key, type: seoCheckLabel(check.taskType), origin: "rule", status: "new",
      objectId: row.id, objectRoute: "/seo", objectKind: "seo_check", dueDate: check.scheduledDate,
      severity: "attention", priority: "normal", score: 24,
      evidence: { source: "SEO-kalender", scheduledDate: check.scheduledDate, url: check.url },
    }, { key, actor: "worker:seo_check_due" });
    active.add(action.id);
  }
  return active;
}

export type SeoFinding = { title: string; evidence: string; next: string; priority: "first" | "later" };

export function pageFindings(observation: PageCheckResult, depth: SeoCheckType): SeoFinding[] {
  if (observation.httpStatus >= 400) {
    return [{
      title: "Siden kunne ikke åbnes", evidence: `Siden returnerede HTTP ${observation.httpStatus}.`,
      next: "Åbn adressen i browseren og kontrollér, om siden er flyttet, fjernet eller midlertidigt nede.",
      priority: "first",
    }];
  }
  const findings: SeoFinding[] = [];
  if (observation.noindex === true) findings.push({
    title: "Siden beder søgemaskiner om at udelade den", evidence: "Sidetjekket fandt en noindex-instruktion.",
    next: "Afklar, om siden skal kunne findes i Google, og ret sidens indstilling i CMS, hvis den skal vises.",
    priority: "first",
  });
  if (observation.robotsTxt.googlebotAllowed === false) findings.push({
    title: "Googles robot har begrænset adgang", evidence: "Sidens adresse ramte en regel i robots.txt.",
    next: "Få den ansvarlige for robots.txt til at gennemgå reglen, hvis Google skal kunne læse siden.",
    priority: "first",
  });
  if (!observation.htmlReadable || depth === "page_check") return findings;
  if (!observation.title) findings.push({
    title: "Sidens titel mangler i HTML-kilden", evidence: "Der blev ikke fundet tekst i sidens title-element.",
    next: "Skriv en titel, der beskriver, hvad gæsten finder på siden.",
    priority: "later",
  });
  if (observation.description === null) findings.push({
    title: "Sidens korte beskrivelse mangler i HTML-kilden", evidence: "Der blev ikke fundet en metabeskrivelse i HTML-kilden.",
    next: "Tilføj en kort beskrivelse af sidens emne og det, gæsten kan gøre på siden.",
    priority: "later",
  });
  if (!observation.h1.length) findings.push({
    title: "Der mangler en hovedoverskrift i HTML-kilden", evidence: "Der blev ikke fundet tekst i et H1-element.",
    next: "Sammenhold HTML-kilden med siden i browseren og giv siden en tydelig hovedoverskrift.",
    priority: "later",
  });
  if (observation.canonical && observation.canonical !== observation.finalUrl) findings.push({
    title: "Siden peger på en anden hovedadresse", evidence: `Hovedadressen i HTML er ${observation.canonical}.`,
    next: "Kontrollér, at det er den adresse, der skal findes i Google.",
    priority: "later",
  });
  return findings;
}

type SearchRow = Awaited<ReturnType<typeof readSearch>>[number];
type Period = { from: string; to: string };
const usablePageDay = (row: SearchRow) => ["ok", "partial"].includes(row.quality) && ["complete", "partial"].includes(row.coverage) &&
  row.clicks !== null && row.impressions !== null;

function searchTotals(rows: SearchRow[], period: Period) {
  const inPeriod = rows.filter((row) => row.date >= period.from && row.date <= period.to);
  const sum = (field: "clicks" | "impressions") => {
    const values = inPeriod.flatMap((row) => row[field] === null ? [] : [row[field]]);
    return values.length ? values.reduce((total, value) => total + value, 0) : null;
  };
  const positioned = inPeriod.filter((row) => row.position !== null && (row.impressions ?? 0) > 0);
  const positionImpressions = positioned.reduce((total, row) => total + (row.impressions ?? 0), 0);
  const impressions = sum("impressions");
  const clicks = sum("clicks");
  const days = new Set(inPeriod.map((row) => row.date)).size;
  const comparable = days === 28 && inPeriod.length === days && inPeriod.every(usablePageDay);
  const complete = comparable && inPeriod.every((row) => row.quality === "ok" && row.coverage === "complete");
  return {
    ...period, days, complete, comparable, impressions, clicks,
    clickRate: clicks !== null && impressions !== null && impressions > 0 ? clicks / impressions : null,
    position: positionImpressions ? positioned.reduce((total, row) => total + Number(row.position) * (row.impressions ?? 0), 0) / positionImpressions : null,
  };
}

export function seoSearchComparison(rows: SearchRow[], asOf: string, selectedProperty?: string) {
  const today = localDay(asOf);
  const yesterday = today.subtract({ days: 1 }).toString();
  const earliest = today.subtract({ days: 7 }).toString();
  const pageRows = rows.filter((row) => row.grain === "page" && row.searchType === "web" &&
    row.date <= yesterday && !["missing", "withheld", "not_applicable"].includes(row.quality));
  const properties = new Set(pageRows.map((row) => row.property));
  const property = selectedProperty ?? (properties.size === 1 ? [...properties][0] : undefined);
  const sameProperty = pageRows.filter((row) => row.property === property);
  const to = sameProperty.reduce<string>((latest, row) =>
    usablePageDay(row) && row.date >= earliest && row.date > latest ? row.date : latest, "") || yesterday;
  const last = localDay(`${to}T12:00:00Z`);
  return {
    property: property ?? null,
    status: sameProperty.length ? "available" : properties.size > 1 && !property ? "multiple_properties" : "missing",
    current: searchTotals(sameProperty, { from: last.subtract({ days: 27 }).toString(), to }),
    previous: searchTotals(sameProperty, { from: last.subtract({ days: 55 }).toString(), to: last.subtract({ days: 28 }).toString() }),
  } as const;
}

function sourceProblem(error: unknown, section: "http" | "index") {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (section === "index" && ["source_not_configured", "source_not_activated", "missing_scope", "not_configured", "permission_denied"].includes(String(code))) {
    return "Tilslut Search Console med læseadgang til den valgte side for at se Googles indekseringsstatus.";
  }
  return section === "http"
    ? "Siden kunne ikke læses fra appen. Kontrollér adressen i browseren og prøv igen."
    : "Googles indekseringsstatus kunne ikke hentes. Prøv igen, eller tjek siden i Search Console.";
}

export async function runSeoCalendarAnalysis(row: RecordData, mode: DataMode, signal?: AbortSignal, jobId?: string) {
  if (row.kind !== "seo_check" || row.archivedAt) throw new AppError("not_found", "Påmindelsen findes ikke.", 404);
  const task = seoCheckSchema.parse(row.data);
  const url = parseAllowedUrl(task.url).href;
  const asOf = appAsOf(mode);
  const demo = mode === "demo" || mode === "test";
  const http = await observePageHttp(url, mode, signal).then(
    (data) => ({ data, problem: null }),
    (error: unknown) => ({ data: null, problem: sourceProblem(error, "http") }),
  );
  signal?.throwIfAborted();
  const target = parseAllowedUrl(http.data?.finalUrl ?? url).href;
  let search: ReturnType<typeof seoSearchComparison> | null = null;
  let indexing: { verdict: string | null; coverage: string | null; property: string } | null = null;
  let indexingProblem: string | null = null;
  if (task.taskType === "full_audit") {
    const today = localDay(asOf);
    const [inspection, facts] = await Promise.all([
      observePageIndex(target, mode, signal).then(
        (data) => ({ data, problem: null }),
        (error: unknown) => ({ data: null, problem: sourceProblem(error, "index") }),
      ),
      readSearch({ page: target, source: "search_console", from: today.subtract({ days: 62 }).toString(),
        to: today.subtract({ days: 1 }).toString() }),
    ]);
    signal?.throwIfAborted();
    const status = inspection.data?.inspectionResult.indexStatusResult;
    const property = inspection.data?.property;
    search = seoSearchComparison(facts, asOf, property);
    if (status && property) indexing = {
      verdict: status.verdict ?? null, coverage: status.coverageState ?? null, property,
    };
    indexingProblem = inspection.problem;
  }
  const findings = http.data ? pageFindings(http.data, task.taskType) : [];
  const result = {
    checkId: row.id, url, taskType: task.taskType, observedAt: asOf, demo,
    http: http.data, httpProblem: http.problem, indexing, indexingProblem, search, findings,
  };
  const { db } = await connection();
  return db.transaction((tx) => withIdempotency(tx, "seo_calendar_analysis", jobId, { id: row.id, url, taskType: task.taskType }, async () => {
    signal?.throwIfAborted();
    const current = await getInTransaction(tx, "seo_check", row.id, { lock: true });
    if (!current || current.archivedAt || current.data.url !== row.data.url || current.data.taskType !== task.taskType) {
      throw new AppError("page_changed", "Siden eller typen blev ændret. Kør analysen igen.", 409);
    }
    const saved = await createInTransaction(tx, "seo_check_result", result, { actor: "worker:seo_check" });
    const analysis = { ...result, id: saved.id };
    await patchInTransaction(tx, "seo_check", current.id, current.version, { latestAnalysis: analysis }, { actor: "worker:seo_check" });
    return analysis;
  }));
}

export type SeoCalendarAnalysis = Awaited<ReturnType<typeof runSeoCalendarAnalysis>>;
