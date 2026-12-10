"use client";

import { Temporal } from "@js-temporal/polyfill";
import { CalendarDays, Check, ChevronLeft, ChevronRight, Clock3, ExternalLink, Plus, Search } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { seoCheckLabel, seoCheckOptions, type SeoCheckType } from "../../domain/seo-checks";
import type { SeoCalendarAnalysis } from "../../server/seo-checks";
import type { SeoSuggestion } from "../../server/seo-suggestions";
import { count, dateText, localDate, pct, rows, shiftDate, string, title, useLoad, type Collection, type Entry } from "../api";
import { OperationResult, useOperation } from "../operations";
import { Card, Definition, Drawer, Empty, Fault, Loading, PageHeader, Status } from "../primitives";
import { useUnsaved, useWorkspace } from "../workspace";
import { SeoPublicationArchive } from "./seo-publication-archive";
import styles from "./seo-calendar.module.css";

const reminderRoute = "/seo/checks";
const suggestionRoute = "/seo/suggestions";

function day(value: string | null | undefined, fallback: string) {
  try {
    return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Temporal.PlainDate.from(value).toString() : fallback;
  } catch {
    return fallback;
  }
}

function nameFor(type: SeoCheckType, url: string) {
  try {
    const path = new URL(url).pathname.split("/").filter(Boolean).at(-1);
    return seoCheckLabel(type) + " · " + (path ? decodeURIComponent(path).replaceAll("-", " ").slice(0, 180) : "akvarium.example");
  } catch {
    return seoCheckLabel(type) + " · akvarium.example";
  }
}

function canonical(value: unknown) {
  try {
    const url = new URL(string(value));
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

function checkType(value: unknown): SeoCheckType {
  return seoCheckOptions.find((option) => option.value === value)?.value ?? "page_check";
}

export function SeoCalendar() {
  const { filters } = useWorkspace();
  const legacy = filters.get("view") === "publication" || (Boolean(filters.get("id")) && filters.get("kind") !== "check");
  return legacy ? <SeoPublicationArchive /> : <ReminderCalendar />;
}

function ReminderCalendar() {
  const { asOf, filters, href } = useWorkspace();
  const router = useRouter();
  const today = localDate(asOf ? new Date(asOf) : undefined);
  const cursor = day(filters.get("month"), today);
  const selectedId = filters.get("id");
  const creating = filters.get("new") === "1";
  const selectedDate = day(filters.get("date"), today);
  const reminders = useLoad<Collection>(reminderRoute + "?limit=5000");
  const suggestions = useLoad<{ items: SeoSuggestion[]; demo: boolean }>(suggestionRoute);
  const remote = useLoad<Entry>(selectedId ? reminderRoute + "/" + encodeURIComponent(selectedId) : null);
  const refetchDetail = remote.reload;
  const refetchList = reminders.reload;
  const refetchSuggestions = suggestions.reload;
  const refresh = useCallback(() => { refetchDetail(); refetchList(); refetchSuggestions(); }, [refetchDetail, refetchList, refetchSuggestions]);
  const [recent, setRecent] = useState<Entry>();
  const [focus, setFocus] = useState<{ type: "day" | "suggestion"; value: string }>();
  const list = [...rows(reminders.data)].sort((a, b) =>
    string(a.data.scheduledDate).localeCompare(string(b.data.scheduledDate)) || title(a).localeCompare(title(b), "da"));
  const upcoming = list.filter((entry) => entry.data.status !== "done");
  const completed = list.filter((entry) => entry.data.status === "done");
  const cached = remote.data ?? list.find((entry) => entry.id === selectedId);
  const entry = recent?.id === selectedId && (!cached || recent.version >= cached.version) ? recent : cached;

  function create(date: string, previous?: Entry, suggestion?: SeoSuggestion) {
    setFocus(suggestion ? { type: "suggestion", value: suggestion.id } : { type: "day", value: date });
    router.push(href("/seo", { month: cursor, new: "1", date, follow: previous?.id, suggestion: suggestion?.id }), { scroll: false });
  }
  function open(check: Entry) {
    setFocus({ type: "day", value: string(check.data.scheduledDate) });
    router.push(href("/seo", { month: cursor, id: check.id, kind: "check" }), { scroll: false });
  }
  function useSuggestion(suggestion: SeoSuggestion, checkId = suggestion.planned?.id) {
    if (checkId) {
      setFocus({ type: "suggestion", value: suggestion.id });
      router.push(href("/seo", { month: cursor, id: checkId, kind: "check" }), { scroll: false });
    } else create(suggestion.suggestedDate, undefined, suggestion);
  }
  function close() {
    if (document.querySelector('.dialog [data-unsaved="true"]') && !window.confirm("Luk uden at gemme?")) return;
    router.replace(href("/seo", { month: cursor }), { scroll: false });
  }
  function saved(value: Entry) {
    setRecent(value);
    refresh();
    if (creating) router.replace(href("/seo", { month: string(value.data.scheduledDate), id: value.id, kind: "check" }), { scroll: false });
  }
  function month(change: number) {
    const next = Temporal.PlainDate.from(cursor).with({ day: 1 }).add({ months: change });
    router.replace(href("/seo", { month: next.toString() }), { scroll: false });
  }
  const follow = filters.get("follow");
  const previous = follow ? list.find((item) => item.id === follow) ?? (recent?.id === follow ? recent : undefined) : undefined;
  const suggestionId = filters.get("suggestion");
  const suggestion = suggestions.data?.items.find((item) => item.id === suggestionId);
  return <>
    <PageHeader title="SEO-kalender" description="Planlæg, hvornår du vil tjekke eller analysere sider på akvarium.example."
      action={<button className="button primary" data-seo-create onClick={() => create(today)}><Plus size={16} aria-hidden />Opret påmindelse</button>} />
    <div className="content-stack">
      <div className={styles.calendarLayout}>
        <Card className={styles.monthCard} title="Planlæg dine sidetjek" subtitle="Klik på en dag for at oprette en påmindelse."
          action={<button className="button small" onClick={() => router.replace(href("/seo", { month: today }), { scroll: false })}>I dag</button>}>
          <MonthCalendar cursor={cursor} today={today} records={list} onMonth={month} onCreate={create} onOpen={open} />
          {reminders.error && <Fault error={reminders.error} retry={reminders.reload} />}
        </Card>
        <SuggestionsPanel suggestions={suggestions} onChoose={useSuggestion} />
        <Card className={styles.plannedCard} title="Planlagte tjek">
          {reminders.loading && !reminders.data ? <Loading /> : upcoming.length ? <TaskList records={upcoming} today={today} onOpen={open} />
            : <Empty title="Ingen planlagte tjek">Vælg en dag i kalenderen for at planlægge det første.</Empty>}
          {completed.length > 0 && <details className="disclosure"><summary>Udførte tjek ({completed.length})</summary>
            <TaskList records={completed} today={today} onOpen={open} />
          </details>}
        </Card>
      </div>
      <Link className="text-button" href={href("/seo", { view: "publication" })}>Se tidligere publiceringsplaner</Link>
    </div>
    <Drawer open={creating || Boolean(selectedId)} onOpenChange={(open) => { if (!open) close(); }}
      title={creating ? "Opret påmindelse" : entry ? title(entry) : "SEO-påmindelse"}
      focusTarget={() => (focus ? document.querySelector<HTMLElement>(`[data-seo-${focus.type}="${CSS.escape(focus.value)}"]`) : null)
        ?? document.querySelector<HTMLElement>("[data-seo-create]")}>
      {creating
        ? (follow && reminders.loading && !previous) || (suggestionId && suggestions.loading && !suggestion) ? <Loading />
          : <TaskEditor key={[selectedDate, follow, suggestionId].join(":")} date={selectedDate} previous={previous} suggestion={suggestion} onSaved={saved} />
        : entry ? <TaskDetails key={entry.id} entry={entry} today={today} onSaved={saved} onRefresh={refresh}
            onFollow={() => create(shiftDate(today, 7), entry)} />
          : remote.error ? <Fault error={remote.error} retry={remote.reload} /> : <Loading />}
    </Drawer>
  </>;
}

function SuggestionsPanel({ suggestions, onChoose }: {
  suggestions: ReturnType<typeof useLoad<{ items: SeoSuggestion[]; demo: boolean }>>;
  onChoose: (suggestion: SeoSuggestion, checkId?: string) => void;
}) {
  const operation = useOperation();
  const items = suggestions.data?.items ?? [];
  const visible = items.filter((item) => !item.hidden);
  const hidden = items.filter((item) => item.hidden);
  async function toggle(item: SeoSuggestion) {
    const result = await operation.run(item.hidden ? "Viser forslaget igen" : "Skjuler forslaget", suggestionRoute, { id: item.id, hidden: !item.hidden });
    if (result) suggestions.reload();
  }
  function showList(entries: SeoSuggestion[]) {
    return <ul className={styles.suggestions}>
      {entries.map((item) => <li key={item.id}>
        <div className={styles.suggestionSource}>
          <Status value={item.priority === "first" ? "critical" : "planned"}
            label={item.priority === "first" ? "Tjek først" : item.priority === "soon" ? "Gennemgå snart" : "Løbende tjek"} />
          {item.checkId && !item.hidden ? <button type="button" className={styles.sourceLink}
            aria-label={"Se grundlag: " + item.title} onClick={() => onChoose(item, item.checkId ?? undefined)}>
            {item.source} · {dateText(item.observedOn, false)}
          </button> : <small>{item.source} · {dateText(item.observedOn, false)}</small>}
        </div>
        <h3>{item.title}</h3>
        <a href={item.url} target="_blank" rel="noreferrer" className={styles.suggestionUrl}><span>{new URL(item.url).pathname}</span><ExternalLink size={13} aria-hidden /></a>
        <p>{item.detail}</p>
        <p>{item.next}</p>
        <div className={styles.suggestionActions}>
          {!item.hidden && <button type="button" className="button small" data-seo-suggestion={item.id} onClick={() => onChoose(item)}>
            {item.planned ? "Åbn planen · " + dateText(item.planned.date, false) : "Planlæg tjek"}
          </button>}
          <button type="button" className="text-button" aria-label={(item.hidden ? "Vis forslag igen: " : "Skjul forslag: ") + item.title}
            disabled={operation.busy || suggestions.loading} onClick={() => toggle(item)}>{item.hidden ? "Vis igen" : "Skjul"}</button>
        </div>
      </li>)}
    </ul>;
  }
  return <Card className={styles.suggestionsCard} title="Forslag til næste tjek" subtitle="Fund fra dine analyser og sider, der trænger til et nyt tjek.">
    {suggestions.data?.demo && items.length > 0 && <small className={styles.exampleData}>Forslag baseret på demonstrationsdata</small>}
    {suggestions.error ? <Fault error={suggestions.error} retry={suggestions.reload} /> : !suggestions.data && suggestions.loading ? <Loading />
      : visible.length ? showList(visible.slice(0, 3)) : <Empty title="Ingen forslag lige nu">Kør et tjek af en vigtig side for at få forslag ud fra de gemte fund.</Empty>}
    {visible.length > 3 && <details className="disclosure"><summary>Flere forslag ({visible.length - 3})</summary>{showList(visible.slice(3))}</details>}
    {hidden.length > 0 && <details className="disclosure"><summary>Skjulte forslag ({hidden.length})</summary>{showList(hidden)}</details>}
    <OperationResult operation={operation} render={() => null} />
  </Card>;
}

function MonthCalendar({ cursor, today, records, onMonth, onCreate, onOpen }: {
  cursor: string; today: string; records: Entry[]; onMonth: (direction: number) => void;
  onCreate: (date: string) => void; onOpen: (entry: Entry) => void;
}) {
  const start = Temporal.PlainDate.from(cursor).with({ day: 1 });
  const first = start.subtract({ days: start.dayOfWeek - 1 });
  const cells = Math.ceil((start.dayOfWeek - 1 + start.daysInMonth) / 7) * 7;
  const monthName = new Intl.DateTimeFormat("da-DK", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(start.toString() + "T12:00:00Z"));
  const byDate = new Map<string, Entry[]>();
  for (const entry of records) {
    const date = string(entry.data.scheduledDate);
    const dated = byDate.get(date) ?? [];
    dated.push(entry);
    byDate.set(date, dated);
  }
  return <div className="calendar-pane">
    <div className="calendar-head"><button className="icon-button" onClick={() => onMonth(-1)} aria-label="Forrige måned"><ChevronLeft size={18} aria-hidden /></button>
      <strong aria-live="polite"><CalendarDays size={16} aria-hidden />{monthName}</strong>
      <button className="icon-button" onClick={() => onMonth(1)} aria-label="Næste måned"><ChevronRight size={18} aria-hidden /></button></div>
    <div className="calendar-grid">
      {["Man", "Tir", "Ons", "Tor", "Fre", "Lør", "Søn"].map((name) => <span key={name} className="calendar-dayname">{name}</span>)}
      {Array.from({ length: cells }, (_, offset) => {
        const date = first.add({ days: offset });
        const iso = date.toString();
        const entries = byDate.get(iso) ?? [];
        return <div className={"calendar-cell " + styles.dayCell + (date.month !== start.month ? " outside" : "")} key={iso}>
          <button className={styles.dayButton} data-seo-day={iso} type="button" onClick={() => onCreate(iso)}
            aria-current={iso === today ? "date" : undefined} aria-label={"Opret påmindelse den " + dateText(iso)}>
            <time dateTime={iso}>{date.day}</time><Plus className={styles.dayPlus} size={13} aria-hidden />
          </button>
          {entries.slice(0, 2).map((entry) => <button type="button" key={entry.id} className={"calendar-event " + styles.event}
            data-done={entry.data.status === "done"} onClick={() => onOpen(entry)} aria-label={title(entry) + " · " + dateText(iso)}>
            <span>{title(entry)}</span>
          </button>)}
          {entries.length > 2 && <small className={styles.more} title="Se alle under planlagte eller udførte tjek">+{entries.length - 2}</small>}
        </div>;
      })}
    </div>
  </div>;
}

function TaskList({ records, today, onOpen }: { records: Entry[]; today: string; onOpen: (entry: Entry) => void }) {
  return <ul className={styles.taskList}>
    {records.map((entry) => {
      const due = string(entry.data.scheduledDate);
      return <li key={entry.id}><button type="button" className={styles.task} onClick={() => onOpen(entry)}>
        <span><strong>{title(entry)}</strong><small>{seoCheckLabel(entry.data.taskType)}</small></span>
        <span><time dateTime={due}>{dateText(due, false)}</time>
          {entry.data.status !== "done" && due <= today && <small className={styles.due}>{due === today ? "I dag" : "Dato passeret"}</small>}</span>
        <ChevronRight size={15} aria-hidden />
      </button></li>;
    })}
  </ul>;
}

function TaskEditor({ date, entry, previous, suggestion, onSaved, onCancel }: {
  date: string; entry?: Entry; previous?: Entry; suggestion?: SeoSuggestion; onSaved: (entry: Entry) => void; onCancel?: () => void;
}) {
  const initialUrl = string(entry?.data.url ?? previous?.data.url ?? suggestion?.url);
  const initialType = checkType(entry?.data.taskType ?? previous?.data.taskType ?? suggestion?.taskType);
  const initialNote = string(entry?.data.note ?? (suggestion ? `${suggestion.next}\n\n${suggestion.source} · ${dateText(suggestion.observedOn)}\n${suggestion.detail}` : undefined));
  const [url, setUrl] = useState(initialUrl);
  const [taskType, setType] = useState(initialType);
  const [scheduledDate, setDate] = useState(date);
  const [note, setNote] = useState(initialNote);
  const operation = useOperation();
  const dirty = url !== initialUrl || taskType !== initialType || scheduledDate !== date || note !== initialNote;
  useUnsaved(dirty && !operation.result);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedUrl = url.trim();
    const name = entry && canonical(trimmedUrl) === canonical(entry.data.url) && taskType === initialType
      ? title(entry) : nameFor(taskType, trimmedUrl);
    const data = { name, url: trimmedUrl, taskType, scheduledDate, note: note.trim() || null, status: entry?.data.status ?? "planned" };
    const result = await operation.run("Gemmer påmindelsen", entry ? reminderRoute + "/" + entry.id : reminderRoute,
      entry ? { data, version: entry.version } : data, entry ? "PATCH" : "POST");
    if (result) onSaved(result as Entry);
  }

  return <form className="form" data-unsaved={dirty && !operation.result} onSubmit={submit}>
    <label className="field"><span>Side på akvarium.example</span><input value={url} type="url" required maxLength={2000}
      placeholder="https://www.akvarium.example/billetter" onChange={(event) => setUrl(event.target.value)} /></label>
    <label className="field"><span>Dato for tjek</span><input type="date" value={scheduledDate} required onChange={(event) => setDate(event.target.value)} /></label>
    <fieldset className={styles.choiceGroup}><legend>Hvad vil du gøre?</legend>
      {seoCheckOptions.map(({ value, label, help }) => <label key={value} className={styles.choice} data-selected={taskType === value}>
        <input type="radio" name="seo-check-type" value={value} checked={taskType === value} onChange={() => setType(value)} />
        <span><strong>{label}</strong><small>{help}</small></span>
      </label>)}
    </fieldset>
    <label className="field"><span>Det vil jeg huske <small>(valgfrit)</small></span>
      <textarea rows={3} maxLength={3000} value={note} onChange={(event) => setNote(event.target.value)} placeholder="F.eks. tjek om åbningstiderne er opdateret" />
    </label>
    <OperationResult operation={operation} render={() => null} />
    <div className="form-footer">
      {onCancel && <button className="button" type="button" disabled={operation.busy} onClick={onCancel}>Annullér</button>}
      <button className="button primary" type="submit" disabled={operation.busy}>{entry ? "Gem ændring" : "Gem påmindelse"}</button>
    </div>
  </form>;
}

function TaskDetails({ entry, today, onSaved, onRefresh, onFollow }: {
  entry: Entry; today: string; onSaved: (entry: Entry) => void; onRefresh: () => void; onFollow: () => void;
}) {
  const { href } = useWorkspace();
  const [editing, setEditing] = useState(false);
  const operation = useOperation();
  const statusChange = useOperation();
  const due = string(entry.data.scheduledDate);
  const done = entry.data.status === "done";
  const taskType = checkType(entry.data.taskType);
  const analysis = (operation.result ?? entry.data.latestAnalysis) as SeoCalendarAnalysis | undefined;
  const current = analysis && analysis.taskType === taskType && canonical(analysis.url) === canonical(entry.data.url) ? analysis : undefined;
  const finished = operation.status === "succeeded";
  useEffect(() => { if (finished) onRefresh(); }, [finished, onRefresh]);
  async function toggleDone() {
    const result = await statusChange.run("Gemmer status", reminderRoute + "/" + entry.id,
      { version: entry.version, status: done ? "planned" : "done" }, "PATCH");
    if (result) onSaved(result as Entry);
  }
  if (editing) return <TaskEditor date={due} entry={entry} onCancel={() => setEditing(false)} onSaved={(updated) => { onSaved(updated); setEditing(false); }} />;
  const url = string(entry.data.url);
  const buttonText = taskType === "page_check" ? "Tjek siden nu" : taskType === "short_audit" ? "Kør kort analyse" : "Kør grundig analyse";
  return <div className="content-stack">
    <Definition values={[
      { label: "Opgave", value: seoCheckLabel(taskType) },
      { label: "Dato for tjek", value: dateText(due) },
      { label: "Status", value: <Status value={done ? "done" : due < today ? "late" : "planned"}
          label={done ? "Udført" : due === today ? "Planlagt til i dag" : due < today ? "Dato passeret" : "Planlagt"} /> },
    ]} />
    {entry.data.note ? <p className={styles.note}>{string(entry.data.note)}</p> : null}
    <a className={styles.openPage} href={url} target="_blank" rel="noreferrer"><span>{url}</span><ExternalLink size={14} aria-hidden /></a>
    {entry.archivedAt ? <Status value="archived" /> : <div className="button-row">
      <button className="button primary" disabled={operation.busy || statusChange.busy}
        onClick={() => operation.run("Undersøger siden", reminderRoute + "/" + entry.id + "/analyse")}><Search size={15} aria-hidden />{buttonText}</button>
      <button className="button" disabled={statusChange.busy || operation.busy} onClick={toggleDone}><Check size={15} aria-hidden />{done ? "Sæt tilbage som planlagt" : "Markér som udført"}</button>
      <button className="button" disabled={operation.busy || statusChange.busy} onClick={() => setEditing(true)}>Ændr dato eller opgave</button>
      {done && <button className="button" onClick={onFollow}><Clock3 size={15} aria-hidden />Planlæg næste tjek</button>}
    </div>}
    <OperationResult operation={statusChange} render={() => null} />
    <OperationResult operation={operation} render={() => null} />
    {current && <AnalysisResults analysis={current} connections={href("/connections")} />}
  </div>;
}

function AnalysisResults({ analysis, connections }: { analysis: SeoCalendarAnalysis; connections: string }) {
  const { search, indexing, http } = analysis;
  const dayOnly = analysis.taskType === "page_check";
  return <Card title="Resultat" subtitle={"Tjekket " + dateText(analysis.observedAt)}>
    <div className="content-stack">
      {analysis.demo && <p className="notice attention">Demoresultat med eksempeldata.</p>}
      {analysis.httpProblem && <p className="notice attention">{analysis.httpProblem}</p>}
      {http && <Definition values={[
        { label: "Åbner siden?", value: http.httpStatus >= 400 ? "Fejl " + http.httpStatus : http.httpStatus < 300 ? "Ja" : "Svar " + http.httpStatus },
        { label: "Beder siden Google om at udelade den?", value: http.noindex === null ? "Kunne ikke afgøres" : http.noindex ? "Ja" : "Ingen sådan instruktion i det læste svar" },
        ...(!dayOnly ? [
          { label: "Titel", value: http.title ?? "Mangler i HTML-kilden" },
          { label: "Kort beskrivelse", value: http.description ?? "Mangler i HTML-kilden" },
          { label: "Hovedoverskrift", value: http.h1.join(" · ") || "Mangler i HTML-kilden" },
        ] : []),
        ...(analysis.taskType === "full_audit" ? [
          { label: "Hovedadressen i HTML", value: http.canonical ?? "Ingen angivet i HTML-kilden" },
          { label: "Viderestillinger", value: count(http.redirects.length) },
          ...(http.finalUrl !== analysis.url ? [{ label: "Siden åbner på", value: http.finalUrl }] : []),
        ] : []),
      ]} />}
      {http && !http.htmlReadable && <p className="muted">Svaret indeholder ingen læsbar sidetekst. Tjek siden i browseren, før du vurderer indholdet.</p>}
      {analysis.findings.length > 0 && <section className={styles.findings}>
        <h3>Det kan du gøre</h3>
        <ol>{analysis.findings.map((finding) => <li key={finding.title}>
          <strong>{finding.title}</strong><p>{finding.evidence}</p><p>{finding.next}</p>
        </li>)}</ol>
      </section>}
      {http && http.htmlReadable && !analysis.findings.length && <p className="muted">Tjekket fandt ingen problemer i de målte forhold.</p>}
      {analysis.taskType === "full_audit" && <>
        <section className="content-stack"><h3>Vises siden i Google?</h3>
          {indexing ? <p>{indexing.verdict === "PASS" ? "Indekseret ifølge Search Console." :
            indexing.coverage ?? "Search Console kunne ikke bekræfte indeksering."}</p>
            : <p>{analysis.indexingProblem ?? "Indekseringsstatus mangler i svaret."}</p>}
        </section>
        {search && <SearchComparison search={search} connections={connections} />}
        {http && http.links.length > 0 && <details className="disclosure"><summary>Interne links i den læste HTML ({http.links.length})</summary>
          <ul>{http.links.map((link) => <li key={link.url}><a href={link.url} target="_blank" rel="noreferrer">{link.text || link.url}</a></li>)}</ul>
        </details>}
      </>}
    </div>
  </Card>;
}

function SearchComparison({ search, connections }: { search: NonNullable<SeoCalendarAnalysis["search"]>; connections: string }) {
  return <section className="content-stack"><h3>Synlighed i Google</h3>
    {search.status === "available" ? <div className={styles.searchPeriods}>
      {[search.current, search.previous].map((period, index) => <div key={period.from}>
        <strong>{index ? "Forrige 28 dage" : "Seneste 28 dage"}</strong>
        <p className="muted">{dateText(period.from, false)} – {dateText(period.to)} · {period.days} af 28 dage med observationer</p>
        <Definition values={[
          { label: "Visninger", value: count(period.impressions) },
          { label: "Klik", value: count(period.clicks) },
          { label: "Andel der klikkede", value: pct(period.clickRate) },
          { label: "Gennemsnitlig placering", value: count(period.position, 1) },
        ]} />
      </div>)}
      {(!search.current.complete || !search.previous.complete) && <p className="muted">Search Console-tallene viser de dage og rækker, der er hentet for denne side.</p>}
    </div> : <>
      <p>{search.status === "multiple_properties" ? "Vælg én Search Console-ejendom for at se tal for siden uden dobbeltoptælling."
        : "Der mangler hentede Search Console-tal for denne side i perioden."}</p>
      <Link className="text-button" href={connections}>Åbn data og forbindelser</Link>
    </>}
  </section>;
}
