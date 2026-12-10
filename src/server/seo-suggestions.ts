import { sql } from "drizzle-orm";
import { z } from "zod";
import { connection } from "../db/client";
import { fingerprint } from "../db/hash";
import { createInTransaction, getInTransaction, list, patchInTransaction, withIdempotency, type RecordData } from "../db/store";
import { calendarDays, dateAdd } from "../domain/metrics";
import { seoCheckSchema, type SeoCheckType } from "../domain/seo-checks";
import { parseAllowedUrl } from "../integrations/seo";
import { AppError, appAsOf, localDay } from "./contracts";
import type { SeoCalendarAnalysis } from "./seo-checks";

type SuggestionDetails = {
  rule: string;
  priority: "first" | "soon" | "routine";
  taskType: SeoCheckType;
  title: string;
  detail: string;
  next: string;
  source: "Sidetjek" | "Search Console" | "SEO-kalender";
};
type Analysis = Omit<SeoCalendarAnalysis, "id">;
type PageChecks = {
  url: string;
  planned: { id: string; date: string } | null;
  lastDone: string | null;
  latest: { id: string; data: Analysis; day: string; at: number; recorded: string } | null;
};

export type SeoSuggestion = SuggestionDetails & {
  id: string; url: string; suggestedDate: string; observedOn: string; hidden: boolean;
  checkId: string | null; planned: PageChecks["planned"];
};
const priorityOrder = { first: 0, soon: 1, routine: 2 };
const fmt = new Intl.NumberFormat("da-DK");

function pageUrl(value: string) {
  try { return parseAllowedUrl(value).href; }
  catch { return null; }
}

function freshFinding(analysis: Analysis): SuggestionDetails | null {
  const first = analysis.findings.find((finding) => finding.priority === "first");
  if (first) return { rule: "technical", priority: "first", taskType: "page_check", source: "Sidetjek",
    title: first.title, detail: first.evidence, next: first.next };
  if (analysis.indexing?.verdict === "FAIL") return {
    rule: "indexing", priority: "first", taskType: "full_audit", title: "Afklar om siden vises i Google", source: "Search Console",
    detail: "Search Console meldte fejl ved kontrollen af indeksering.",
    next: "Åbn siden i URL-inspektion og kontrollér, om Google har valgt en anden adresse, eller om siden er udelukket med vilje.",
  };
  if (analysis.httpProblem) return {
    rule: "retry", priority: "soon", taskType: "page_check", title: "Prøv sidetjekket igen", source: "Sidetjek",
    detail: "Appen kunne ikke læse siden ved sidste forsøg.",
    next: "Åbn adressen i din browser og kør sidetjekket igen. Kontrollér adgangen til siden, hvis problemet gentager sig.",
  };
  const search = analysis.search;
  if (search?.status === "available" && (search.current.comparable ?? search.current.complete) &&
    (search.previous.comparable ?? search.previous.complete)) {
    const prior = search.previous.clicks;
    const current = search.current.clicks;
    if (prior !== null && current !== null && prior >= 50 && prior - current >= 20 && current / prior <= .75) {
      return {
        rule: "click_drop", priority: "soon", taskType: "full_audit", title: "Undersøg færre klik fra Google", source: "Search Console",
        detail: `De hentede sidetal viser ${fmt.format(current)} klik mod ${fmt.format(prior)} i de foregående 28 dage. Der er målinger for alle datoer i begge perioder.`,
        next: "Sammenlign sidens søgeord, visninger og placeringer i de to perioder, og se om faldet følger sæsonen eller en ændring på siden.",
      };
    }
  }
  const content = analysis.findings.find((finding) => finding.priority === "later");
  return content ? { rule: "content", priority: "soon", taskType: "short_audit", source: "Sidetjek",
    title: content.title, detail: content.evidence, next: content.next } : null;
}

export function suggestSeoChecks(checks: RecordData[], analyses: RecordData[], asOf: string): SeoSuggestion[] {
  const today = localDay(asOf).toString();
  const endOfData = Date.parse(asOf);
  const pages = new Map<string, PageChecks>();
  const byCheck = new Map<string, { page: PageChecks; type: SeoCheckType }>();
  for (const row of checks) {
    const parsed = seoCheckSchema.safeParse(row.data);
    if (row.archivedAt || !parsed.success) continue;
    const { url, scheduledDate, status, taskType, completedDate } = parsed.data;
    const canonical = pageUrl(url);
    if (!canonical) continue;
    const page = pages.get(canonical) ?? { url: canonical, planned: null, lastDone: null, latest: null };
    pages.set(canonical, page);
    byCheck.set(row.id, { page, type: taskType });
    if (status === "planned" && (!page.planned || scheduledDate < page.planned.date)) {
      page.planned = { id: row.id, date: scheduledDate };
    }
    const doneOn = completedDate ?? scheduledDate;
    if (status === "done" && doneOn <= today && (!page.lastDone || doneOn > page.lastDone)) {
      page.lastDone = doneOn;
    }
  }
  for (const row of analyses) {
    const data = row.data as Analysis;
    const check = byCheck.get(data.checkId);
    if (row.archivedAt || !check || pageUrl(data.url) !== check.page.url || data.taskType !== check.type || !Array.isArray(data.findings)) continue;
    const at = Date.parse(data.observedAt);
    const latest = check.page.latest;
    if (!Number.isFinite(at) || at > endOfData || (latest && (at < latest.at || (at === latest.at && row.createdAt <= latest.recorded)))) continue;
    check.page.latest = { id: row.id, data, day: localDay(data.observedAt).toString(), at, recorded: row.createdAt };
  }
  const suggestions: SeoSuggestion[] = [];
  for (const page of pages.values()) {
    const fresh = page.latest && calendarDays(page.latest.day, today) <= 30;
    const observation = fresh && page.latest ? freshFinding(page.latest.data) : null;
    const last = [page.lastDone, page.latest?.day].filter(Boolean).sort().at(-1);
    if (observation && page.latest) {
      suggestions.push({ ...observation, url: page.url, id: fingerprint([page.url, observation.rule, page.latest.id]),
        observedOn: page.latest.day, checkId: page.latest.data.checkId, hidden: false, planned: page.planned,
        suggestedDate: dateAdd(today, observation.priority === "first" ? 0 : 3) });
    } else if (!page.planned && last && calendarDays(last, today) >= 90) {
      suggestions.push({ rule: "repeat", priority: "routine", taskType: "page_check", title: "Tid til et nyt sidetjek",
        source: "SEO-kalender", detail: `Der er gået ${fmt.format(calendarDays(last, today))} dage siden det senest registrerede tjek.`,
        next: "Åbn siden og gennemgå priser, åbningstider, vigtige links og det næste, gæsten skal gøre.",
        id: fingerprint([page.url, "repeat", last]), url: page.url, observedOn: last, checkId: null, hidden: false,
        planned: null, suggestedDate: dateAdd(today, 7) });
    }
  }
  return suggestions.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority]
    || b.observedOn.localeCompare(a.observedOn) || a.url.localeCompare(b.url, "da"));
}

const preference = "seo_suggestion_preference";
const suggestionUpdate = z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), hidden: z.boolean() });

export async function seoSuggestions(mode: string) {
  const [checks, analyses, preferences] = await Promise.all([
    list("seo_check", { limit: 5000 }), list("seo_check_result", { limit: 5000, sort: { field: "createdAt", direction: "desc" } }),
    list(preference, { filters: { hidden: true }, limit: 5000 }),
  ]);
  const hidden = new Set(preferences.map((record) => record.data.suggestionId));
  return { items: suggestSeoChecks(checks, analyses, appAsOf(mode)).map((item) => ({ ...item, hidden: hidden.has(item.id) })),
    demo: mode === "demo" || mode === "test" };
}

export async function updateSeoSuggestion(input: unknown, mode: string, key?: string) {
  const { id, hidden } = suggestionUpdate.parse(input);
  const result = await seoSuggestions(mode);
  if (!result.items.some((item) => item.id === id)) throw new AppError("not_found", "Forslaget findes ikke længere. Opdatér kalenderen.", 404);
  const hashed = fingerprint([preference, mode, id]);
  const recordId = `${hashed.slice(0, 8)}-${hashed.slice(8, 12)}-4${hashed.slice(13, 16)}-8${hashed.slice(17, 20)}-${hashed.slice(20, 32)}`;
  const { db } = await connection();
  return db.transaction((tx) => withIdempotency(tx, "seo-suggestion", key, { id, hidden }, async () => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${recordId}, 0))`);
    const current = await getInTransaction(tx, preference, recordId, { lock: true });
    if (current?.data.hidden !== hidden) {
      if (current) await patchInTransaction(tx, preference, recordId, current.version, { hidden });
      else await createInTransaction(tx, preference, { suggestionId: id, hidden }, { id: recordId });
    }
    return { id, hidden };
  }));
}
