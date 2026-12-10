"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, ArrowUpDown, ArrowUpRight, Bookmark, ListFilter, Plus, RotateCw, Search, X } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import {
  keywordExclusionMatcher, keywordExclusionQueryLimit, keywordKey, keywordLanguages, keywordMarkets,
  keywordPage, keywordSortSchema, parseKeywordExclusions, type KeywordExclusionMode,
  type KeywordLanguage, type KeywordMarket, type KeywordObservation, type KeywordSort,
} from "../../domain/keywords";
import type { KeywordPlannerResult, KeywordResearch } from "../../server/keywords";
import { count, dateText, pct, scoped, string, useLoad, type Data, type Entry } from "../api";
import { OperationResult, useOperation } from "../operations";
import { Card, Definition, Empty, Fault, Loading, Status } from "../primitives";
import { options, RecordEditor, RecordModule, type InputField } from "../records";
import { useWorkspace } from "../workspace";
import styles from "./keywords.module.css";

const route = "/keywords/saved";
const keywordStatuses = options(["new", "Ny"], ["review", "Undersøges"], ["ready", "Klar til brug"], ["parked", "På pause"]);
const keywordUses = options(["both", "Sider og annoncer"], ["website", "Sider på akvarium.example"], ["ads", "Google Ads"]);
const keywordFields: InputField[] = [
  { name: "name", label: "Søgeord", full: true, required: true },
  { name: "use", label: "Bruges til", type: "select", choices: keywordUses, default: "both" },
  { name: "status", label: "Status", type: "select", choices: keywordStatuses, default: "new" },
  { name: "page", label: "Side på akvarium.example", type: "url", help: "Tilføj den side, du vil arbejde med.", full: true },
  { name: "note", label: "Notat", type: "textarea", help: "Skriv det næste, du vil undersøge eller afprøve.", full: true },
];
const sourceLabels = { manual: "Eget søgeord", local_idea: "Idé til undersøgelse", search_console: "Search Console", keyword_planner: "Keyword Planner" } as const;
type Source = keyof typeof sourceLabels;
type Candidate = { name: string; page?: string; source: Source; evidence?: Data; note?: string };

function SaveCandidate({ text, onClick }: { text: string; onClick: () => void }) {
  return <button className="button small" aria-label={`Gem ${text}`} onClick={onClick}>
    <Bookmark size={14} aria-hidden /> Gem
  </button>;
}

function KeywordExclusions({ terms, match, onChange }: {
  terms: string[];
  match: KeywordExclusionMode;
  onChange: (terms: string[], match: KeywordExclusionMode) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = parseKeywordExclusions([...terms, input.current?.value ?? ""].join(","));
    if (next.length === terms.length) {
      setError(terms.length ? "Tilføj et ord eller udtryk, der ikke allerede er på listen." : "Skriv et ord eller udtryk.");
      return;
    }
    if (next.join(",").length > keywordExclusionQueryLimit) {
      setError("Filteret er for langt til adressen. Fjern et ord eller udtryk, og prøv igen.");
      return;
    }
    setError("");
    event.currentTarget.reset();
    input.current?.focus();
    onChange(next, match);
  }

  function remove(next: string[], mode = match) {
    setError("");
    onChange(next, mode);
    input.current?.focus();
  }

  return <section className={styles.exclusions} aria-labelledby="keyword-exclusions-heading">
    <div>
      <h3 id="keyword-exclusions-heading"><ListFilter size={17} aria-hidden />Skjul ord</h3>
      <p className="muted" id="keyword-exclusions-help">Skjul målinger og forslag, der indeholder et af ordene. Gemte søgeord bliver stående.</p>
    </div>
    <form className={styles.exclusionForm} onSubmit={add}>
      <label className="field"><span>Ord eller udtryk, du vil skjule</span><input ref={input} type="text" required autoComplete="off"
        maxLength={keywordExclusionQueryLimit} placeholder="Fx akvarium, dyr" aria-describedby="keyword-exclusions-help" aria-invalid={Boolean(error)}
        onChange={() => error && setError("")} /></label>
      <button className="button" type="submit"><Plus size={16} aria-hidden />Tilføj</button>
      <label className={`field ${styles.exclusionMatch}`}><span>Ord skal findes som</span>
        <select value={match} onChange={event => onChange(terms, event.target.value === "contains" ? "contains" : "words")}>
          <option value="words">Hele ord og udtryk</option>
          <option value="contains">Også dele af ord</option>
        </select>
      </label>
    </form>
    {error && <p role="alert" className="field-error">{error}</p>}
    {terms.length > 0 && <div className={styles.exclusionSelection}>
      <ul className={styles.exclusionChips} aria-label="Ord i filteret">{terms.map((term, index) => <li key={keywordKey(term)}>
        <button type="button" className={styles.exclusionChip} aria-label={`Fjern ${term} fra filteret`}
          onClick={() => remove(terms.filter((_, entryIndex) => index !== entryIndex))}><span>{term}</span><X size={15} aria-hidden /></button>
      </li>)}</ul>
      <button type="button" className="text-button" onClick={() => remove([], "words")}>Ryd filter</button>
    </div>}
  </section>;
}

function HiddenKeywords({ hidden }: { hidden: number }) {
  return hidden > 0 ? <p className="muted" aria-live="polite">{count(hidden)} {hidden === 1 ? "resultat er" : "resultater er"} skjult af dit filter.</p> : null;
}

const metricLabels: Record<KeywordSort["field"], string> = {
  impressions: "Visninger", clicks: "Klik", ctr: "Klikrate", position: "Placering",
};

function QueryTable({ result, save, sortBy, sortFocus }: {
  result: KeywordResearch;
  save: (item: KeywordObservation) => void;
  sortBy: (sort: KeywordSort) => void;
  sortFocus: (button: HTMLButtonElement, sort: KeywordSort) => void;
}) {
  return <div className={`table-scroll ${styles.tableScroll}`} tabIndex={0} role="region" aria-label="Søgeord med data fra Search Console">
    <table className={styles.table}>
      <caption className="visually-hidden">Søgeord med data fra Search Console</caption>
      <thead><tr><th scope="col">Søgeord</th>{keywordSortSchema.shape.field.options.map(field => {
        const label = metricLabels[field];
        const active = result.sort?.field === field ? result.sort.direction : null;
        const next = active === "asc" ? "desc" : active === "desc" || field === "position" ? "asc" : "desc";
        const Icon = active === "asc" ? ArrowUp : active === "desc" ? ArrowDown : ArrowUpDown;
        return <th key={field} scope="col" aria-sort={active === "asc" ? "ascending" : active === "desc" ? "descending" : undefined}>
          <button type="button" className="table-sort" aria-label={`Sortér ${label} ${next === "asc" ? "stigende" : "faldende"}`}
            onClick={() => sortBy({ field, direction: next })}
            ref={button => { if (button && active) sortFocus(button, { field, direction: active }); }}>
            {label}<Icon size={12} aria-hidden />
          </button>
        </th>;
      })}<th scope="col"><span className="visually-hidden">Gem</span></th></tr></thead>
      <tbody>{result.observed.map(item => <tr key={JSON.stringify([item.query, item.page])}>
        <th scope="row"><strong>{item.query}</strong>
          {item.isOpportunity && <span className={styles.detail}>{item.reason}</span>}
          {item.page && <Link className={`text-button ${styles.detail}`} href={item.page} target="_blank" rel="noreferrer">
            {new URL(item.page).pathname}<ArrowUpRight size={13} aria-hidden />
          </Link>}
        </th>
        <td>{count(item.impressions)}</td><td>{count(item.clicks)}</td>
        <td>{pct(item.ctr)}</td><td>{count(item.position, 1)}</td>
        <td><SaveCandidate text={item.query} onClick={() => save(item)} /></td>
      </tr>)}</tbody>
    </table>
  </div>;
}

const competitionLabels = { LOW: "Lav", MEDIUM: "Mellem", HIGH: "Høj" } as const;

function PlannerResult({ result, hide, save }: { result: KeywordPlannerResult; hide: (text: string) => boolean; save: (idea: Candidate) => void }) {
  if (!result.items.length) return <Empty title="Keyword Planner fandt ingen forslag">Prøv et bredere emne eller et andet land.</Empty>;
  const items = result.items.filter(item => !hide(item.text));
  return <div className="content-stack">
    <div className="status-row">
      {result.evidenceMode === "demo" && <Status value="demo" label="Eksempeltal" />}
      <p className="muted">{keywordMarkets[result.market]} · {keywordLanguages[result.language]} · Udgangspunkt: {result.term}</p>
    </div>
    {items.length ? <div className={`table-scroll ${styles.tableScroll}`} tabIndex={0} role="region" aria-label="Forslag fra Keyword Planner">
      <table className={styles.table}><caption className="visually-hidden">Forslag fra Keyword Planner</caption>
        <thead><tr><th scope="col">Søgeord</th><th scope="col">Estimat pr. måned</th><th scope="col">Annoncekonkurrence</th>
          <th scope="col"><span className="visually-hidden">Gem</span></th></tr></thead>
        <tbody>{items.map((item, index) => <tr key={JSON.stringify([item.text, index])}>
          <th scope="row">{item.text}</th><td>{count(item.averageMonthlySearches)}</td>
          <td>{item.competition ? competitionLabels[item.competition] : "—"}</td>
          <td><SaveCandidate text={item.text} onClick={() => save({
            name: item.text, page: result.page ?? undefined, source: "keyword_planner",
            evidence: {
              keyword: item.text, reference: result.term, market: result.market, language: result.language,
              averageMonthlySearches: item.averageMonthlySearches, fixture: result.evidenceMode === "demo",
            },
          })} /></td></tr>)}</tbody>
      </table>
    </div> : <Empty title="Filteret skjuler alle forslag fra Keyword Planner">Fjern et ord fra filteret for at se forslagene.</Empty>}
    <HiddenKeywords hidden={result.items.length - items.length} />
    {items.length > 0 && <p className="muted">Google estimerer de månedlige søgninger i det valgte land. Annoncekonkurrence beskriver, hvor mange annoncører der byder på søgeordet.</p>}
    {result.limited && <p className="muted">Google har sendt de første {count(result.items.length)} forslag. Brug et mere præcist emne for at indsnævre listen.</p>}
  </div>;
}

function PlannerPanel({ initial, page, accounts, hide, save }: {
  initial: string;
  page: string;
  accounts: KeywordResearch["plannerAccounts"];
  hide: (text: string) => boolean;
  save: (idea: Candidate) => void;
}) {
  const { mode, scope, href } = useWorkspace();
  const operation = useOperation();
  const [term, setTerm] = useState(initial);
  const result = operation.result as KeywordPlannerResult | undefined;
  const demo = mode === "demo";
  const available = demo || accounts.length > 0;
  const market = Object.hasOwn(keywordMarkets, scope.market) ? scope.market as KeywordMarket : "DK";
  const defaultLanguage: KeywordLanguage = market === "SE" ? "sv" : market === "DE" ? "de" : "da";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void operation.run("Henter søgeord fra Keyword Planner", "/keywords/planner", {
      term: term.trim(), ...(page ? { page } : {}),
      market: values.get("market"), language: values.get("language"),
      ...(demo ? {} : { account: values.get("account") }),
    });
  }

  return <Card title="Keyword Planner" subtitle="Find flere varianter og få Googles estimat for månedlige søgninger.">
    <div className="content-stack">
      {!available && <Empty title="Google Ads-forbindelsen skal aktiveres" action={<Link className="button small" href={href("/connections")}>Data og forbindelser</Link>}>
        Du kan stadig gemme dine egne idéer og arbejde med de gemte Search Console-tal.
      </Empty>}
      {available && <form className="form" onSubmit={submit}>
        <div className="form-grid">
          <label className="field full"><span>Udgangspunkt i Keyword Planner</span><input required maxLength={160}
            value={term} onChange={event => setTerm(event.target.value)} placeholder="Fx akvarium billetter" /></label>
          <label className="field"><span>Land</span><select name="market" defaultValue={market}>{Object.entries(keywordMarkets).map(([value, label]) =>
            <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="field"><span>Sprog</span><select name="language" defaultValue={defaultLanguage}>{Object.entries(keywordLanguages).map(([value, label]) =>
            <option key={value} value={value}>{label}</option>)}</select></label>
          {!demo && <label className="field full"><span>Google Ads-konto</span><select name="account" required>{accounts.map(account =>
            <option key={account.id} value={account.id}>{account.label}</option>)}</select></label>}
        </div>
        <div className="button-row"><button className="button" disabled={operation.busy || !term.trim()}><Search size={15} aria-hidden />
          {demo ? "Se eksempeltal fra Keyword Planner" : "Hent forslag fra Keyword Planner"}</button></div>
      </form>}
      <OperationResult operation={operation} render={() => null} compact />
      {result && <PlannerResult result={result} hide={hide} save={save} />}
    </div>
  </Card>;
}

function SavedKeywordDetails({ entry }: { entry: Entry }) {
  const source = string(entry.data.source, "manual") as Source;
  const evidence = entry.data.evidence as Data | undefined;
  const page = keywordPage(string(entry.data.page));
  const measuredPage = keywordPage(string(evidence?.page));
  return <div className="content-stack">
    <Definition values={[
      { label: "Kilde", value: sourceLabels[source] ?? sourceLabels.manual },
      ...(evidence?.fixture ? [{ label: "Data", value: "Demonstration" }] : []),
      ...(evidence?.keyword ? [{ label: "Søgeord bag tallene", value: string(evidence.keyword) }] : []),
      ...(measuredPage ? [{ label: "Målt side", value: new URL(measuredPage).pathname }] : []),
      ...(evidence?.from && evidence?.to ? [{ label: "Periode", value: `${dateText(evidence.from)} – ${dateText(evidence.to)}` }] : []),
      ...(evidence && "impressions" in evidence ? [{ label: "Visninger", value: count(evidence.impressions) }] : []),
      ...(evidence && "clicks" in evidence ? [{ label: "Klik", value: count(evidence.clicks) }] : []),
      ...(evidence && "position" in evidence ? [{ label: "Placering", value: count(evidence.position, 1) }] : []),
      ...(evidence && "averageMonthlySearches" in evidence ? [{ label: "Estimerede søgninger pr. måned", value: count(evidence.averageMonthlySearches) }] : []),
      ...(evidence?.market ? [{ label: "Land", value: keywordMarkets[string(evidence.market) as KeywordMarket] ?? string(evidence.market) }] : []),
      ...(evidence?.language ? [{ label: "Sprog", value: keywordLanguages[string(evidence.language) as KeywordLanguage] }] : []),
      ...(page ? [{ label: "Side", value: <Link href={page} target="_blank" rel="noreferrer">{new URL(page).pathname}</Link> }] : []),
    ]} />
    {Boolean(entry.data.note) && <p>{string(entry.data.note)}</p>}
  </div>;
}

export function Keywords() {
  const { filters, scope, href } = useWorkspace();
  const router = useRouter();
  const [candidate, setCandidate] = useState<Candidate>();
  const [formError, setFormError] = useState("");
  const pendingSortFocus = useRef<KeywordSort>(undefined);
  const term = (filters.get("q") ?? "").slice(0, 160);
  const page = keywordPage(filters.get("page") ?? "") ?? "";
  const property = filters.get("property") ?? "";
  const exclusions = parseKeywordExclusions((filters.get("exclude") ?? "").slice(0, keywordExclusionQueryLimit));
  const exclusionMatch: KeywordExclusionMode = filters.get("excludeMatch") === "contains" ? "contains" : "words";
  const exclusionParams = { exclude: exclusions.join(","), excludeMatch: exclusionMatch === "contains" ? exclusionMatch : undefined };
  const sort = keywordSortSchema.safeParse({ field: filters.get("keywordSort"), direction: filters.get("keywordDirection") }).data;
  const sortParams = { keywordSort: sort?.field, keywordDirection: sort?.direction };
  const hiddenKeyword = keywordExclusionMatcher(exclusions, exclusionMatch);
  const query = useLoad<KeywordResearch>(scoped("/keywords/research", scope, { q: term, page, property, ...exclusionParams, ...sortParams }));
  const result = query.data;
  const fetchQueries = useOperation();

  function showResearch(params: Record<string, string | undefined>) {
    const url = href("/keywords", { ...sortParams, ...params });
    if (url !== window.location.pathname + window.location.search) window.history.pushState(null, "", url);
  }

  function sortBy(next: KeywordSort) {
    pendingSortFocus.current = next;
    showResearch({ q: term, page, property, ...exclusionParams, keywordSort: next.field, keywordDirection: next.direction });
  }

  function restoreSortFocus(button: HTMLButtonElement, active: KeywordSort) {
    const pending = pendingSortFocus.current;
    if (pending?.field === active.field && pending.direction === active.direction) {
      pendingSortFocus.current = undefined;
      button.focus();
    }
  }

  function changeExclusions(terms: string[], match: KeywordExclusionMode) {
    showResearch({
      q: term, page, property, exclude: terms.join(","), excludeMatch: match === "contains" ? match : undefined,
    });
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError("");
    const values = new FormData(event.currentTarget);
    const rawPage = String(values.get("page") ?? "").trim();
    const targetPage = rawPage ? keywordPage(rawPage) : "";
    if (targetPage === null) {
      setFormError("Brug en https-adresse til en side på akvarium.example.");
      return;
    }
    showResearch({
      ...exclusionParams,
      q: String(values.get("term") ?? "").trim(),
      page: targetPage,
      property: String(values.get("property") ?? property),
    });
  }

  async function fetchFromSearchConsole() {
    const response = await fetchQueries.run("Henter målinger fra Search Console", "/keywords/search-console", {
      from: scope.from, to: scope.to, ...(page ? { page } : {}), property: result?.property ?? undefined,
    });
    if (response !== undefined) query.reload();
  }

  function add(item?: Candidate) {
    setCandidate(item);
    router.push(href("/keywords", { q: term, page, property, ...exclusionParams, ...sortParams, new: "1" }), { scroll: false });
  }

  function saveObserved(item: KeywordObservation) {
    add({
      name: item.query,
      page: item.page ?? undefined,
      source: "search_console",
      evidence: {
        ...item.dataRange,
        keyword: item.query, page: item.page ?? undefined,
        property: result?.property ?? undefined,
        impressions: item.impressions, clicks: item.clicks, position: item.position,
        snapshotIds: item.snapshots, fixture: result?.evidenceMode === "demo",
      },
    });
  }

  return <RecordModule route={route} title="Søgeord" singular="søgeord" tableTitle="Gemte søgeord"
    hideCreate fields={keywordFields}
    columns={[
      { name: "use", label: "Bruges til", render: ({ data }) => keywordUses.find(item => item.value === data.use)?.label ?? "Begge" },
      { name: "status", label: "Status", render: ({ data }) => <Status value={data.status} label={keywordStatuses.find(item => item.value === data.status)?.label ?? "Ny"} /> },
      { name: "source", label: "Kilde", render: ({ data }) => sourceLabels[string(data.source) as Source] ?? sourceLabels.manual },
    ]}
    toolbar={<button className="button primary small" data-create-trigger onClick={() => add()}><Plus size={15} aria-hidden />Gem eget søgeord</button>}
    createEditor={onSaved => <RecordEditor route={route} fields={keywordFields} initial={candidate} label="Gem søgeord"
      transform={values => ({ ...values, page: values.page ?? null, source: candidate?.source ?? "manual", evidence: candidate?.evidence })}
      onSaved={entry => { setCandidate(undefined); onSaved(entry); }} />}
    transform={values => ({ ...values, page: values.page ?? null })}
    details={entry => <SavedKeywordDetails entry={entry} />}
    before={<>
      <Card title="Undersøg et søgeord" subtitle="Søg på et emne, eller vælg den side på akvarium.example, du vil arbejde med.">
        <form className="form" key={JSON.stringify([term, page, property])} onSubmit={search}>
          <div className="form-grid">
            <label className="field"><span>Søgeord eller emne</span><input name="term" maxLength={160} defaultValue={term} placeholder="Fx akvarium billetter" /></label>
            <label className="field"><span>Side på akvarium.example (valgfri)</span><input name="page" type="url" maxLength={2000} defaultValue={page} placeholder="https://www.akvarium.example/billetter" /></label>
            {(result?.properties.length ?? 0) > 1 && <label className="field"><span>Search Console-ejendom</span>
              <select name="property" defaultValue={result?.property ?? ""}>{result?.properties.map(value => <option key={value}>{value}</option>)}</select>
            </label>}
          </div>
          {formError && <p className="field-error" role="alert">{formError}</p>}
          <div className="button-row">
            <button className="button primary"><Search size={15} aria-hidden />Find søgeord</button>
            {(term || page) && <button type="button" className="button" onClick={() => {
              setFormError("");
              showResearch({ property, ...exclusionParams });
            }}>Ryd søgning</button>}
          </div>
        </form>
        <KeywordExclusions terms={exclusions} match={exclusionMatch} onChange={changeExclusions} />
      </Card>
      <Card title="Søgeord med målinger" subtitle={`Search Console · ${dateText(scope.from)} – ${dateText(scope.to)}`}
        action={result?.searchConsoleReady ? <button className="button small" disabled={fetchQueries.busy} onClick={() => void fetchFromSearchConsole()}>
          <RotateCw size={14} aria-hidden />Hent målinger
        </button> : undefined}>
        {query.loading && !result ? <Loading /> : query.error ? <Fault error={query.error} retry={query.reload} /> : result &&
          <div className="content-stack">
            {result.evidenceMode === "demo" && <div className="status-row"><Status value="demo" /><span className="muted">Syntetiske søgninger og målinger</span></div>}
            <HiddenKeywords hidden={result.hidden.observed} />
            {result.observed.length > 0 ? <><QueryTable result={result} save={saveObserved} sortBy={sortBy} sortFocus={restoreSortFocus} />
              <p className="muted">Tallene gælder akvarium.example i perioden. Klikrate er andelen af visninger, der gav et klik. Placeringen vægter dage med mange visninger højere. Search Console viser et udsnit af søgningerne.</p>
              {result.totalObserved > result.observed.length && <p className="muted">Viser {count(result.observed.length)} af {count(result.totalObserved)} søgeord. Indsnævr med et emne eller en side.</p>}
              {result.limited && <p className="muted">Udsnittet har nået datagrænsen. Vælg en kortere periode for at se flere detaljer.</p>}
            </> : result.status === "all_hidden" ? <Empty title="Filteret skjuler alle søgeord med målinger">Fjern et ord fra filteret for at se flere søgeord.</Empty>
              : <Empty title={result.status === "no_match" ? "Ingen søgeord matcher emnet" : page ? "Der er ingen målinger for denne side i perioden" : "Der er ingen gemte søgeordsmålinger i perioden"}
              action={!result.searchConsoleReady && result.evidenceMode !== "demo" ? <Link className="button small" href={href(result.connectionUrl)}>Data og forbindelser</Link> : undefined}>
              {result.status === "no_match" ? "Prøv et bredere emne, eller se idéerne nedenfor." : result.searchConsoleReady ? "Brug Hent målinger til at hente det valgte udsnit." : "Vælg en anden periode, eller hent søgeord fra en aktiv Search Console-forbindelse."}
            </Empty>}
            <OperationResult operation={fetchQueries} render={data => <p>{string(data.message)}</p>} compact />
          </div>}
      </Card>
      {result && <Card title="Nye idéer at undersøge" subtitle="Gem de idéer, du vil arbejde med på akvarium.example eller i Google Ads.">
        <div className="content-stack">
          <HiddenKeywords hidden={result.hidden.ideas} />
          {result.ideas.length ? <ul className={styles.ideas}>{result.ideas.map(idea => <li key={keywordKey(idea.text)}>
            <div><strong>{idea.text}</strong><p>{idea.reason}</p><small>Søgevolumen ukendt</small></div>
            <SaveCandidate text={idea.text} onClick={() => add({ name: idea.text, page: page || undefined, source: "local_idea", note: idea.reason })} />
          </li>)}</ul> : result.hidden.ideas ? <Empty title="Filteret skjuler alle idéer">Fjern et ord fra filteret for at se idéerne.</Empty>
            : <p className="muted">Prøv et bredere emne for at få flere idéer.</p>}
        </div>
      </Card>}
      <PlannerPanel key={JSON.stringify([term, page, scope.market])} initial={term} page={page} accounts={result?.plannerAccounts ?? []} hide={hiddenKeyword} save={add} />
    </>}
    description="Find ud af, hvad folk søger efter, og gem søgeord til dine sider og kampagner." />;
}
