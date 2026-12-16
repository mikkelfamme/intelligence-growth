"use client";

import { CircleAlert, Download, History, Play, RotateCw, Upload } from "lucide-react";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { array, count, dateText, number, object, scoped, string, useLoad, type Data, type Entry } from "../api";
import { Card, Definition, Details, Fault, Loading, PageHeader, Status } from "../primitives";
import { DataQualityCard } from "../trust-bar";
import { OperationResult, useOperation } from "../operations";
import { options, RecordModule, type InputField } from "../records";
import { useWorkspace } from "../workspace";
import { GoogleChange } from "./google-change";

const connectionFields: InputField[] = [
  { name: "name", label: "Visningsnavn", full: true, required: true },
  { name: "provider", label: "Kilde", type: "select", required: true, default: "manual", choices: options(
    ["bigquery", "BigQuery"], ["google_ads", "Google Ads"], ["meta", "Meta"], ["search_console", "Search Console"],
    ["ga4", "GA4"], ["microsoft_ads", "Bing Ads"], ["openai_ads", "OpenAI Ads"],
    ["klaviyo", "Klaviyo"], ["pagespeed", "PageSpeed"], ["tickets", "Billetsystem"], ["parking", "Parkering"], ["manual", "Manuel import"],
  ) },
  { name: "config", label: "Runtimekonfiguration", type: "json", help: "Brug udelukkende offentlige tekniske værdier. Nøgler og tokens konfigureres på serveren." },
];

export function Connections() {
  const { mode, workspaceLive, trust, href } = useWorkspace();
  if (workspaceLive) return <>
    <PageHeader title="Data og forbindelser" description="Tilslut dine konti, og se hvilke dage tallene dækker." />
    <div className="content-stack"><DataQualityCard trust={trust} href={href} /><WorkspaceConnections /><ObservedData /><div className="panel-grid"><Importer /><SystemPanel /></div></div>
  </>;
  return <RecordModule route="/connections" title="Data og forbindelser" singular="forbindelse" description="Se datadækning, verificer kapabiliteter og følg synkroniseringer."
    tableTitle="Datakilder" fields={connectionFields} columns={[
      { name: "status", label: "Status", render: ({ data }) => <Status value={data.status} /> },
      { name: "lastSuccess", label: "Seneste succes", render: ({ data }) => dateText(data.lastSuccess ?? data.lastSuccessAt) },
      { name: "liveVerified", label: "Liveverificering", render: ({ data }) => data.liveVerified === true ? <Status value="ok" label="Liveverificeret" />
        : <Status value="unverified" label={data.source === "fixture" ? "Fixtureafprøvet" : "Afventer liveverificering"} /> },
    ]}
    details={(entry, refresh) => <ConnectionDetails entry={entry} refresh={refresh} />}
    before={<DataQualityCard trust={trust} href={href} />}
    after={<div className="content-stack">{mode !== "demo" && mode !== "test" && <ObservedData />}<div className="panel-grid"><Importer /><SystemPanel /></div></div>} />;
}

const workspaceProviders: Record<string, string> = {
  bigquery: "Henter rapportdata på tværs af annonce- og analysekilder i organisationens BigQuery.",
  google_ads: "Viser kampagnetal fra de tre Google Ads-konti via Googles API.",
  ga4: "Henter GA4-rapporter om trafik, køb og omsætning, herunder salg fra shop.akvarium.example.",
  meta: "Henter kampagnemålinger fra Metas annoncekonto.",
  search_console: "Læser organisk søgning for akvarium.example via Googles API.",
  microsoft_ads: "Henter forbrug, klik og resultater fra Bing-annoncekontoens egne rapporter.",
  openai_ads: "Henter forbrug og kampagneresultater fra OpenAI Ads Manager.",
  klaviyo: "Kontrollerer segmentet for Årskort købt eller fornyet de seneste 300 dage. Brug segmentet under Målgrupper.",
};

const viewLabels: Record<string, string> = {
  vw_control_center_business_daily: "GA4 · Ejendom", vw_control_center_paid_daily: "Google Ads og Meta · Konti",
  vw_control_center_paid_google_segmented: "Google Ads · Kampagner", meta_campaign_daily: "Meta · Kampagner",
  gsc_daily: "Search Console · Ejendom", gsc_query_daily: "Search Console · Søgeord", gsc_page_daily: "Search Console · Sider",
  campaign_performance_daily: "Bing Ads · Konti",
  p_ads_AccountConversionStats_8888888888: "Google Ads B2C · Køb og butiksbesøg",
};

const historyLabels: Record<string, string> = {
  queued: "I kø", running: "Henter data", waiting: "Fortsætter automatisk",
  error: "Hentningen er stoppet", paused: "Pauset", complete: "Hentningen er gennemført",
};

function historyIsActive(status: string) {
  return ["queued", "running", "waiting"].includes(status);
}

function nextHistoryAttempt(value: unknown) {
  const date = new Date(string(value));
  return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat("da-DK", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Copenhagen",
  }).format(date);
}

function HistoryProgress({ history }: { history: Data }) {
  const status = string(history.status);
  const from = string(history.from);
  const to = string(history.to);
  const completed = number(history.completedDays, 0) ?? 0;
  const total = number(history.totalDays);
  const next = nextHistoryAttempt(history.nextAttemptAt);
  const message = string(history.errorMessage);

  return <section className="history-progress" aria-label="BigQuery-hentning" aria-live="polite">
    <div className="status-row"><strong>{history.scope === "all" ? "Hele historikken" : "Valgt periode"}</strong>
      <Status value={status} label={historyLabels[status]} /></div>
    {from && to ? <p>{dateText(from)} – {dateText(to)}</p> : null}
    {total !== null && total > 0 ? <>
      <progress aria-label="Fremdrift for BigQuery-hentning" max={total} value={completed} />
      <p>{count(completed)} af {count(total)} dage behandlet</p>
    </> : status === "complete" ? <p>BigQuery returnerede ingen rækker i perioden.</p>
      : !from && historyIsActive(status) ? <p>Finder de tidligste rapportdatoer i BigQuery.</p> : null}
    {status === "waiting" && next ? <p>Næste forsøg {next} dansk tid.</p> : null}
    {message ? <p className={status === "error" ? "field-error" : undefined}>{message}</p> : null}
    {historyIsActive(status) ? <p className="muted">Hentningen fortsætter automatisk, mens arbejdsrummet kører.</p> : null}
  </section>;
}

function WorkspaceConnections() {
  const { href, scope, refreshStatus } = useWorkspace();
  const sources = useLoad<Data>("/connections/workspace");
  const operation = useOperation();
  const reload = sources.reload;
  const items = array<Data>(sources.data?.items);
  const main = items.find(item => item.provider === "bigquery");
  const history = object(main?.history);
  const historyStatus = string(history.status);
  const historyActive = historyIsActive(historyStatus);
  useEffect(() => {
    if (operation.terminal) { reload(); refreshStatus(); }
  }, [operation.terminal, reload, refreshStatus]);
  useEffect(() => {
    if (!historyActive || sources.loading) return;
    const timer = setTimeout(reload, historyStatus === "waiting" ? 30_000 : 3_000);
    return () => clearTimeout(timer);
  }, [historyActive, historyStatus, sources.loading, reload]);
  useEffect(() => {
    if (historyStatus === "complete") refreshStatus();
  }, [historyStatus, refreshStatus]);

  async function change(provider: string, action: "sync" | "history" | "resume" | "pause", active: boolean) {
    const range = action === "sync" && (provider === "bigquery" || active && provider !== "klaviyo") ? { from: scope.from, to: scope.to } : undefined;
    const label = { sync: "Henter direkte fra kilden", history: "Starter hentning af hele historikken", resume: "Fortsætter hentning", pause: "Sætter kilden på pause" }[action];
    await operation.run(label, "/connections/workspace", { provider, action, range });
    reload();
  }

  function sourceCard(source: Data) {
    const id = string(source.provider);
    const missing = array(source.missing);
    const active = source.active === true;
    const hasCoverage = Boolean(source.coveredFrom && source.coveredTo);
    const status = string(source.status);
    const isBigQuery = id === "bigquery";
    const canResume = isBigQuery && ["error", "paused"].includes(historyStatus);
    const coveredSources = Object.entries(object(source.coverageByMapping));
    const availableSources = Object.entries(object(source.availableByMapping));
    const actions = <div className="button-row">
      {!source.blockedBy && missing.length === 0 && <>
        {canResume && <button className="button primary" disabled={operation.busy} onClick={() => void change(id, "resume", active)}>
          <Play size={14} aria-hidden />Fortsæt hentning
        </button>}
        <button className={`button ${canResume ? "" : "primary"}`} disabled={operation.busy || isBigQuery && historyActive} onClick={() => void change(id, "sync", active)}>
          <RotateCw size={14} aria-hidden />{id === "klaviyo" ? "Kontrollér Årskort-segmentet" : isBigQuery || active ? "Hent valgt periode" : "Forbind og hent 30 dage"}
        </button>
        {isBigQuery && <button className="button" disabled={operation.busy || historyActive} onClick={() => void change(id, "history", active)}>
          <History size={14} aria-hidden />Hent hele historikken
        </button>}
      </>}
      {active && <button className="button small" disabled={operation.busy} onClick={() => void change(id, "pause", active)}>Sæt på pause</button>}
    </div>;
    if (id === "ga4" && source.ga4TotalsViaBigQuery === true) return <article className="notice live-source" key={id}>
      <div className="content-stack">
        <div className="status-row"><strong>GA4</strong><Status value="ok" label="GA4-tal via BigQuery" /></div>
        <p>BigQuery leverer GA4-tal for trafik, registrerede køb og omsætning.</p>
        <details className="disclosure"><summary>Direkte GA4 · UTM/QR og webshop</summary>
          <div className="content-stack">
            <p>{source.ga4UtmViaBigQuery === true ? "UTM- og QR-målinger hentes også via BigQuery." : "Den direkte forbindelse henter målinger for kampagnelinks og QR-koder med UTM-tags."} Salg fra shop.akvarium.example kræver direkte GA4-adgang.</p>
            <div className="status-row"><Status value={missing.length > 0 ? "pending" : active ? status : "configured"}
              label={missing.length > 0 ? "Afventer læseadgang til UTM/QR og webshop" : active ? undefined : "Klar til at forbinde"} /></div>
            {missing.length > 0 && <ul>{missing.map(item => <li key={string(item)}>{string(item)}</li>)}</ul>}
            {source.errorMessage ? <p className="field-error">{string(source.errorMessage)}</p> : null}
            {array(source.warnings).filter(warning => string(warning).includes("webshoptal")).map(warning => <p className="muted" key={string(warning)}>{string(warning)}</p>)}
            {actions}
          </div>
        </details>
      </div>
    </article>;
    if (id === "microsoft_ads" && source.bingTotalsViaBigQuery === true) return <article className="notice live-source" key={id}>
      <div className="content-stack">
        <div className="status-row"><strong>Bing Ads</strong><Status value="ok" label="Bing Ads-tal via BigQuery" /></div>
        <p>BigQuery leverer klik og forbrug på kontoniveau. Den direkte rapport kan også give valuta, kampagne-id og resultater.</p>
        <details className="disclosure"><summary>Direkte Bing Ads-rapport</summary>
          {missing.length > 0 && <ul>{missing.map(item => <li key={string(item)}>{string(item)}</li>)}</ul>}
          {source.errorMessage ? <p className="field-error">{string(source.errorMessage)}</p> : null}
          {actions}
        </details>
      </div>
    </article>;
    return <article className="notice live-source" key={id}>
      <div className="content-stack">
        <div className="status-row"><strong>{string(source.name)}</strong><Status value={source.blockedBy || missing.length ? "pending" : active ? status : "configured"}
          label={source.blockedBy ? "Bruges via anden forbindelse" : missing.length ? "Afventer læseadgang"
            : active ? undefined : status === "paused" ? "Pauset" : "Klar til at forbinde"} /></div>
        <p>{workspaceProviders[id]}</p>
        {source.blockedBy ? <p className="muted">{string(source.blockedBy)} henter allerede disse tal.</p> : null}
        {missing.length > 0 && !source.blockedBy && (id === "bigquery"
          ? <p>Kør <code>Forbind-BigQuery.cmd</code> fra programmappen, og log ind med din Google-konto. Vælg derefter <strong>Tjek opsætning igen</strong>.</p>
          : <details className="disclosure"><summary>Se hvilken adgang der mangler</summary><ul>{missing.map(item => <li key={string(item)}>{string(item)}</li>)}</ul></details>)}
        {source.errorMessage && (!isBigQuery || !historyActive && source.errorMessage !== history.errorMessage) ? <p className="field-error">{string(source.errorMessage)}</p> : null}
        {isBigQuery && historyStatus ? <HistoryProgress history={history} /> : null}
        {source.live ? <Definition values={[
          { label: "Senest hentet direkte", value: dateText(source.lastSuccess) },
          ...(hasCoverage ? [{ label: "Dækker", value: `${dateText(source.coveredFrom, false)} – ${dateText(source.coveredTo)}` }] : []),
          ...(id === "klaviyo" ? [{ label: "Segment-id", value: string(source.segmentId) }] : []),
          ...(active && source.nextScheduledAt ? [{ label: "Næste planlagte hentning", value: dateText(source.nextScheduledAt) }] : []),
        ]} /> : null}
        {isBigQuery && hasCoverage && <Link className="text-button" href={href("/overview", { from: string(source.coveredFrom), to: string(source.coveredTo) })}>
          Vis hentet historik i Mit overblik
        </Link>}
        {(coveredSources.length > 0 || availableSources.length > 0 || array(source.warnings).length > 0) && <details className="disclosure"><summary>Se datodækningen for hver kilde</summary>
          {availableSources.length > 0 && <><strong>Tilgængeligt i BigQuery</strong><Definition values={availableSources.map(([view, entry]) => {
            const coverage = object(entry);
            return { label: viewLabels[view] ?? view, value: coverage.to ? `${dateText(coverage.from)} – ${dateText(coverage.to)}`
              : string(coverage.message) || "Ingen daterede rækker" };
          })} /></>}
          {availableSources.length > 0 && coveredSources.length > 0 ? <strong>Gemt i arbejdsrummet</strong> : null}
          <Definition values={coveredSources.map(([view, entry]) => {
            const coverage = object(entry);
            const rows = typeof coverage.rows === "number" ? ` · ${count(coverage.rows)} rækker` : "";
            return { label: viewLabels[view] ?? view, value: coverage.to ? `${dateText(coverage.from, false)} – ${dateText(coverage.to)}${rows}` : "Ingen rækker i perioden" };
          })} />
          {array(source.warnings).map(warning => <p className="muted" key={string(warning)}>{string(warning)}</p>)}
        </details>}
        {actions}
      </div>
    </article>;
  }

  const separate = items.filter(item => ["openai_ads", "microsoft_ads", "klaviyo"].includes(string(item.provider)));
  const ga4ViaBigQuery = items.find(item => item.provider === "ga4" && item.ga4TotalsViaBigQuery === true);
  const direct = items.filter(item => item !== ga4ViaBigQuery && ["google_ads", "ga4", "meta", "search_console"].includes(string(item.provider)));
  return <Card title="Liveforbindelser" subtitle="Tilsluttede rapportkilder opdateres dagligt, mens arbejdsrummet kører."
    action={<button className="button small" onClick={reload}><RotateCw size={14} aria-hidden />Tjek opsætning igen</button>}>
    <div className="content-stack">
      {sources.error ? <Fault error={sources.error} retry={reload} /> : null}
      {!sources.data ? !sources.error && <Loading /> : <>
        {sources.data.settingsError ? <p className="notice attention">Opsætningsfilen til de direkte forbindelser kunne ikke læses. Kontrollér filen i Windows-brugerprofilen.</p> : null}
        {main ? sourceCard(main) : null}
        <OperationResult operation={operation} render={result => result.status === "queued" ? historyStatus ? null : <p role="status">Hentningen er i kø.</p>
          : result.status === "paused" ? <p role="status">Forbindelsen er sat på pause.</p>
          : typeof result.memberCount === "number" ? <p role="status">Klaviyo bekræftede {count(result.memberCount)} profiler i segmentet.</p>
          : result.errorMessage ? <p className="field-error">{string(result.errorMessage)}</p>
          : result.coveredTo ? <p role="status">Kilden svarede. Seneste dato i den hentede periode er {dateText(result.coveredTo)}.</p>
          : <p role="status">Kilden returnerede ingen rækker for perioden.</p>} />
        {ga4ViaBigQuery ? sourceCard(ga4ViaBigQuery) : null}
        <div className="content-stack">{separate.map(sourceCard)}</div>
        <details className="disclosure"><summary>Direkte forbindelser til Google Ads, {ga4ViaBigQuery ? "" : "GA4, "}Meta og Search Console</summary>
          <div className="content-stack">{direct.map(sourceCard)}</div>
        </details>
        <p className="muted">Forbindelser ud over BigQuery sættes op med deres egne læseadgange i <code>Live-Connections.env</code> i Windows-brugerprofilen. Se <code>docs/WINDOWS.md</code> i programmappen.</p>
      </>}
    </div>
  </Card>;
}

const observedSources: Record<string, string> = { google_ads: "Google Ads", meta: "Meta Ads", ga4: "GA4", search_console: "Search Console" };

function ObservedData() {
  const { refreshStatus } = useWorkspace();
  const imports = useLoad<Data>("/imports/observed");
  const operation = useOperation();
  const [file, setFile] = useState<File>();
  const [fileError, setFileError] = useState("");
  const entries = array<Data>(imports.data?.items);

  async function ingest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) return;
    const form = event.currentTarget;
    setFileError("");
    if (file.size > 16 * 1024 * 1024) {
      setFileError("Vælg en fil på højst 16 MB.");
      return;
    }
    const manifest: unknown = await file.text().then((value) => JSON.parse(value)).catch(() => null);
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      setFileError("Vælg en gyldig JSON-fil med kildetal.");
      return;
    }
    if (await operation.run("Indlæser kildetal", "/imports/observed", manifest)) {
      form.reset();
      setFile(undefined);
      imports.reload();
      refreshStatus();
    }
  }

  return <Card title="Indlæste kildetal" subtitle="Se, hvor de gemte tal kommer fra, og hvilke datoer de dækker.">
    <div className="content-stack">
      {imports.error ? <Fault error={imports.error} retry={imports.reload} /> : entries.length > 0 ? <div className="table-scroll" tabIndex={0} role="region" aria-label="Indlæste kildetal">
        <table><caption className="visually-hidden">Indlæste kildetal</caption><thead><tr>{["Kilde", "Periode", "Hentet", "Dækning"].map((label) => <th scope="col" key={label}>{label}</th>)}</tr></thead>
          <tbody>{entries.map((entry) => <tr key={string(entry.snapshotId)}>
            <td><strong>{observedSources[string(entry.source)] ?? string(entry.source)}</strong><div className="muted">{string(entry.accountId)}</div>
              <details className="disclosure"><summary>Se grundlaget</summary><p>{string(entry.evidence)}</p><small>{count(entry.rowCount)} rækker</small></details></td>
            <td>{dateText(entry.from, false)} – {dateText(entry.to)}</td>
            <td>{dateText(entry.observedAt)}</td>
            <td><Status value={entry.coverage} label={entry.coverage === "complete" ? "Komplet" : "Delvis"} /></td>
          </tr>)}</tbody></table>
      </div> : <p className="muted">{imports.loading ? "Henter oplysninger om indlæste tal…" : "Der er endnu ingen indlæste kildetal."}</p>}
      <form className="form" onSubmit={ingest}>
        <label className="field"><span>Ny fil med kildetal</span><input type="file" accept=".json,application/json" required onChange={(event) => { setFile(event.target.files?.[0]); setFileError(""); operation.reset(); }} /></label>
        {fileError && <p role="alert">{fileError}</p>}
        <div className="button-row"><button className="button" disabled={!file || operation.busy}><Upload size={15} aria-hidden />Indlæs kildetal</button></div>
      </form>
      <OperationResult operation={operation} render={(result) => <p role="status">Indlæsningen er gemt. {count(result.rows)} rækker i filen.</p>} />
    </div>
  </Card>;
}

function ConnectionDetails({ entry, refresh }: { entry: Entry; refresh: () => void }) {
  const { scope, mode } = useWorkspace();
  const operation = useOperation({ resume: true });
  const detail = entry.data;
  const coverage = object(detail.coverage);
  const capability = detail.capabilities;
  const missing = array(detail.missing ?? detail.missingFields);
  return <div className="content-stack">
    <div className="status-row"><Status value={detail.status} /><span className="muted">{detail.liveVerified ? "Liveverificeret" : mode === "demo" ? "Testforbindelse med syntetiske data" : "Afventer liveverificering"}</span></div>
    <Definition values={[
      { label: "Seneste forsøg", value: dateText(detail.lastAttempt ?? detail.lastAttemptAt) },
      { label: "Seneste succes", value: dateText(detail.lastSuccess ?? detail.lastSuccessAt) },
      { label: "Seneste datodækning", value: detail.coveredFrom ? dateText(detail.coveredFrom, false) + " – " + dateText(detail.coveredTo) : coverage.from ? dateText(coverage.from) + " – " + dateText(coverage.to) : dateText(detail.coveredThrough) },
      ...(typeof detail.syncedFrom === "string" ? [{ label: "Historik hentet tilbage til", value: dateText(detail.syncedFrom, false) }] : []),
      { label: "Næste planlagte kørsel", value: dateText(detail.nextScheduledAt ?? detail.nextRunAt ?? detail.nextScheduled) },
    ]} />
    {(missing.length > 0 || Boolean(detail.errorMessage)) && <div className="notice attention"><CircleAlert size={16} aria-hidden /><div>
      <strong>Afventer opsætning eller data</strong>{missing.map((value, index) => <p key={index}>{string(object(value).label ?? value)}</p>)}{detail.errorMessage ? <p>{string(detail.errorMessage)}</p> : null}
    </div></div>}
    {Boolean(capability) && <details className="disclosure"><summary>Kapabiliteter og scopes</summary><Details data={{ capabilities: capability, scopes: detail.scopes }} /></details>}
    <div className="button-row">
      <button className="button primary" disabled={operation.busy} onClick={async () => { await operation.run("Verificerer forbindelse", "/connections/" + entry.id + "/verify"); refresh(); }}><Play size={15} aria-hidden />Verificér forbindelse</button>
      <button className="button" disabled={operation.busy} onClick={async () => { await operation.run("Starter synkronisering", "/sync-runs", { ...scope, connectionId: entry.id }); refresh(); }}><RotateCw size={15} aria-hidden />Synkronisér periode</button>
    </div>
    <OperationResult operation={operation} />
    {detail.provider === "google_ads" && <GoogleChange key={entry.id} entry={entry} />}
  </div>;
}

const kinds = options(
  ["campaign", "Kampagner"], ["budget", "Budgetter"], ["media", "Medieforbrug"], ["seo_plan", "Landingssider"],
  ["ticket", "Ordrer og billetter"], ["web_campaign", "GA4 · UTM-kampagner"], ["context", "Kalender og kontekst"],
);
const canonicalFields: Record<string, string[]> = {
  campaign: ["externalId", "name", "source", "accountId", "channel", "product", "market", "primary"],
  budget: ["externalId", "name", "budget", "currency", "from", "to", "accountId", "channel", "product", "market"],
  media: ["externalId", "date", "accountId", "campaignId", "channel", "spend", "currency", "impressions", "clicks", "product", "market", "sourceTimezone", "taxBasis", "clickKind"],
  web_campaign: ["date", "accountId", "utmSource", "utmMedium", "utmCampaign", "sessions", "checkoutSessions", "purchaseSessions", "purchases", "webRevenue", "currency", "product", "market", "region", "sourceTimezone"],
  seo_plan: ["externalId", "name", "url", "campaignStart", "plannedDate", "publishedDate", "channels", "product", "market"],
  ticket: ["externalId", "subject", "date", "amount", "currency", "product", "quantity", "visitDate", "status", "refundId", "refundAmount", "scanId", "scanDate", "market"],
  context: ["externalId", "name", "date", "kind", "note"],
};
const importStatuses: Record<string, string> = { new: "Ny", changed: "Ændret", unchanged: "Uændret", rejected: "Afvist" };

function Importer() {
  const { filters } = useWorkspace();
  const [kind, setKind] = useState(filters.get("import") === "ga4_utm" ? "web_campaign" : "campaign");
  const [name, setName] = useState("");
  const [currency, setCurrency] = useState("");
  const [file, setFile] = useState<File>();
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [data, setData] = useState<Data>();
  const [partial, setPartial] = useState(false);
  const [chosen, setChosen] = useState<number[]>([]);
  const [visible, setVisible] = useState(15);
  const preview = useOperation();
  const commit = useOperation();
  const rows = array<Data>(data?.rows);
  const columns = array<string>(data?.columns);
  const eligible = rows.filter((row) => row.state !== "rejected");
  const total = number(data?.total, 0) ?? 0;
  const previewId = string(data?.id);

  async function inspect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) return;
    const form = new FormData();
    form.set("file", file);
    form.set("kind", kind);
    if (name.trim()) form.set("source", name.trim());
    if (currency) form.set("defaultCurrency", currency);
    if (Object.keys(mapping).length) form.set("mapping", JSON.stringify(mapping));
    const result = await preview.run("Forbereder import", "/imports/preview", form);
    if (result) {
      const next = object(result);
      setData(next);
      setVisible(15);
      setPartial(false);
      setChosen(array<Data>(next.rows).filter((row) => row.state !== "rejected").map((row) => Number(row.index)));
      commit.reset();
    }
  }

  function apply() {
    if (!previewId) return;
    const payload = partial ? { allowPartial: true, rows: chosen } : {};
    void commit.run("Indlæser valgte rækker", "/imports/" + previewId + "/commit", payload);
  }

  return <Card title="Importér Excel eller CSV" subtitle="Forhåndsvis kolonner, ændringer og afviste rækker før indlæsning.">
    <div className="content-stack">
      <form className="form" onSubmit={inspect}>
        {kind === "web_campaign" && <p className="muted">Indlæs én række pr. dato og UTM-kombination fra samme GA4-ejendom. Brug de præcise værdier fra linket. Indlæs checkout- og købssessioner, når de er målt i den samme gruppe sessioner.</p>}
        <div className="form-grid">
          <label className="field"><span>Datatype</span><select value={kind} onChange={(event) => { setKind(event.target.value); setData(undefined); setMapping({}); commit.reset(); }}>
            {kinds.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="field"><span>Kildens navn</span><input value={name} onChange={(event) => setName(event.target.value)} required={kind === "media" || kind === "ticket"} /></label>
          <label className="field"><span>Standardvaluta</span><select value={currency} onChange={(event) => setCurrency(event.target.value)}>
            <option value="">Læs fra fil</option><option value="DKK">DKK</option><option value="EUR">EUR</option><option value="USD">USD</option><option value="SEK">SEK</option>
          </select></label>
          <label className="field full"><span>Importfil</span><input type="file" accept=".xlsx,.csv,.tsv" onChange={(event) => { setFile(event.target.files?.[0]); setData(undefined); setMapping({}); commit.reset(); }} required /></label>
        </div>
        {columns.length > 0 && <details className="disclosure"><summary>Kolonnemapping</summary>
          <div className="form-grid">
            {canonicalFields[kind].map((field) => <label className="field" key={field}><span>{field}</span><select value={mapping[field] ?? string(object(data?.mapping)[field])} onChange={(event) => setMapping({ ...mapping, [field]: event.target.value })}>
              <option value="">Automatisk</option>{columns.map((column) => <option key={column} value={column}>{column}</option>)}</select></label>)}
          </div>
        </details>}
        <div className="button-row"><button className="button primary" disabled={!file || preview.busy}><Upload size={15} aria-hidden />Forhåndsvis import</button>
          <a className="button" href={scoped("/api/v1/imports/template", {}, { kind })} download><Download size={14} aria-hidden />Hent skabelon</a></div>
      </form>
      <OperationResult operation={preview} render={() => null} />
      {previewId && <div className="content-stack">
        <Definition values={[
          { label: "Nye", value: count(data?.new) }, { label: "Ændrede", value: count(data?.changed) },
          { label: "Uændrede", value: count(data?.unchanged) }, { label: "Afviste", value: count(data?.rejected) },
          { label: "Udløber", value: dateText(data?.expiresAt) },
        ]} />
        <label className="field field-checkbox"><input type="checkbox" checked={partial} onChange={(event) => setPartial(event.target.checked)} />Tillad delvis import og vælg godkendte rækker</label>
        <div className="table-scroll" role="region" tabIndex={0} aria-label="Importforhåndsvisning"><table><caption className="visually-hidden">Importforhåndsvisning</caption>
          <thead><tr><th scope="col">Række</th><th scope="col">Status</th><th scope="col">Felter og forskelle</th></tr></thead>
          <tbody>{rows.slice(0, visible).map((row) => {
            const index = Number(row.index);
            return <tr key={index}>
              <td>{partial && row.state !== "rejected" && <label><input type="checkbox" checked={chosen.includes(index)} onChange={(event) => setChosen(event.target.checked ? [...chosen, index] : chosen.filter((value) => value !== index))} /><span className="visually-hidden">Vælg række</span></label>} {count(index)}</td>
              <td><Status value={row.state === "rejected" ? "error" : "ok"} label={importStatuses[string(row.state)] ?? string(row.state)} /></td>
              <td>{row.errors ? <Details data={row.errors} /> : <details className="disclosure"><summary>{string(object(row.data).name ?? object(row.data).date ?? object(row.data).externalId, "Vis værdier")}</summary>
                <Details data={row.before ? { Før: row.before, Efter: row.data } : row.data} />
              </details>}</td>
            </tr>;
          })}</tbody>
        </table></div>
        {visible < total && <button className="button small" onClick={() => setVisible(visible + 50)}>Vis flere rækker</button>}
        <div className="button-row"><button className="button primary" disabled={!eligible.length || commit.busy || commit.result !== undefined || (Number(data?.rejected) > 0 && !partial) || (partial && !chosen.length)}
          onClick={apply}>Godkend og indlæs {count(partial ? chosen.length : eligible.length)} rækker</button></div>
        <OperationResult operation={commit} render={(result) => <Definition values={[{ label: "Indlæst", value: count(result.imported) },
          { label: "Uændret", value: count(result.unchanged) }, { label: "Kvittering", value: string(result.id) }]} />} />
      </div>}
    </div>
  </Card>;
}

const dateTimeText = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Copenhagen" }).format(date);
};

/** Workeren som Cloud Run Job: seneste kørsel og næste planlagte kørsel i stedet for "offline". */
function WorkerJob({ job }: { job: Record<string, unknown> }) {
  const full = job.detail === "full";
  const labels: Record<string, string> = {
    succeeded: "Seneste kørsel lykkedes", failed: "Seneste kørsel fejlede", running: "Kører nu",
    pending: "Starter", cancelled: "Seneste kørsel annulleret", unknown: "Kører som Cloud Run Job",
  };
  const state = full ? string(job.state, "unknown") : "unknown";
  const exit = typeof job.exitCode === "number" ? ` (exit ${job.exitCode})` : "";
  return <div className="content-stack">
    <Status value={state} label={labels[state] ?? labels.unknown} />
    {full && typeof job.lastRunAt === "string" && <small className="muted">Seneste: {dateTimeText(job.lastRunAt)}{exit}</small>}
    {typeof job.nextRunAt === "string" && <small className="muted">Næste: {dateTimeText(job.nextRunAt)}</small>}
  </div>;
}

export function SystemPanel() {
  const status = useLoad<Data>("/system");
  const data = status.data;
  return <Card title="Driftsstatus" action={<button className="button small" onClick={status.reload}><RotateCw size={14} aria-hidden />Opdatér</button>}>
    {status.error ? <Fault error={status.error} retry={status.reload} /> : <div className="content-stack">
      <Definition values={[
        { label: "Web", value: <Status value={data?.web ?? data?.status ?? "pending"} /> },
        { label: "Worker", value: data?.workerJob ? <WorkerJob job={object(data.workerJob)} /> : <Status value={object(data?.worker).status ?? data?.worker ?? "pending"} /> },
        { label: "Migration", value: string(data?.migration ?? data?.migrationVersion, "—") },
        { label: "Seneste backup", value: dateText(data?.lastBackup ?? object(data?.backup).lastSuccess) },
      ]} />
      {data && <details className="disclosure"><summary>Jobstatus og ressourcegrænser</summary><Details data={data} /></details>}
    </div>}
  </Card>;
}
