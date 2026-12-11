"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowDown, ArrowDownRight, ArrowRight, ArrowUp, ArrowUpRight, CalendarClock, ChartNoAxesColumnIncreasing, CircleCheck,
  ClipboardCheck, Banknote, LayoutGrid, NotebookPen, ReceiptText, Save, SlidersHorizontal, Wallet,
} from "lucide-react";
import { Area, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useMemo, useState, type ReactNode } from "react";
import type { OverviewMetricKey } from "../../domain/overview";
import { array, count, dateText, localDate, money, number, object, pct, request, rows, scoped, string, title, useLoad, type Collection, type Data, type Entry } from "../api";
import { Card, Definition, Details, Drawer, Empty, Fault, Loading, PageHeader, Status, statusLabel } from "../primitives";
import { RecordEditor } from "../records";
import { useWorkspace } from "../workspace";
import { ActionStatusControl, isUrgentAction } from "./action-status";
import type { CampaignItem, CampaignPortfolio } from "./campaign-data";
import styles from "./cockpit.module.css";
import { TodayBrief } from "./today";

type MetricDescription = { label: string; path: string; icon: typeof Wallet; definition: string };
const metricDescriptions: Record<string, MetricDescription> = {
  spend: { label: "Medieforbrug", path: "/budget", icon: Wallet, definition: "Faktiske medieomkostninger i valgt scope med samme valuta og kendt dækning." },
  revenue: { label: "Nettoomsætning", path: "/reports", icon: Banknote, definition: "Omsætning fra ordresystemet efter registrerede refunderinger." },
  orders: { label: "Ordrer", path: "/reports", icon: ReceiptText, definition: "Registrerede kvalificerede ordrer. Købere og gæster opgøres særskilt." },
  observedRevenue: { label: "Købsomsætning i GA4", path: "/budget", icon: Banknote, definition: "GA4's registrerede købsomsætning for den valgte periode." },
  observedTransactions: { label: "Køb i GA4", path: "/budget", icon: ReceiptText, definition: "Transaktioner registreret af GA4 i den valgte periode." },
  roas: { label: "ROAS", path: "/budget", icon: ArrowUpRight, definition: "Den værdi, annonceplatformen tilskriver, for hver krone brugt på annoncer. Værdi og forbrug dækker samme konto og rapportdatoer." },
  attributedValue: { label: "Tilskrevet annonceværdi", path: "/budget", icon: Banknote, definition: "Værdien fra den samme annoncerapport, som ROAS bruger." },
  shopRevenue: { label: "Salg fra webshop", path: "/connections", icon: Banknote, definition: "Købsomsætning, som GA4 registrerer på shop.akvarium.example. Det er en måling fra webanalyse." },
  shopPurchases: { label: "Køb i webshop", path: "/connections", icon: ReceiptText, definition: "Antal køb, som GA4 registrerer på shop.akvarium.example." },
  storeVisits: { label: "Butiksbesøg · Google Ads", path: "/connections", icon: CalendarClock, definition: "Estimerede fysiske besøg i Google Ads B2C-rapportens primære konverteringer. Dage uden rapporterede tal udelades." },
  averagePurchaseValue: { label: "Gns. købsværdi i GA4", path: "/budget", icon: Banknote, definition: "Registreret købsomsætning i GA4 divideret med køb for de samme dage." },
  impressions: { label: "Eksponeringer", path: "/funnel", icon: ChartNoAxesColumnIncreasing, definition: "Registrerede visninger fra de valgte kilder." },
  clicks: { label: "Klik", path: "/funnel", icon: ChartNoAxesColumnIncreasing, definition: "Klik med den valgte kildes klikdefinition." },
  cpm: { label: "CPM", path: "/budget", icon: Wallet, definition: "Medieforbrug pr. 1.000 eksponeringer med sammenligneligt datagrundlag." },
  cpc: { label: "CPC", path: "/budget", icon: Wallet, definition: "Medieforbrug divideret med antal klik." },
  ctr: { label: "CTR", path: "/funnel", icon: ChartNoAxesColumnIncreasing, definition: "Summerede klik divideret med summerede eksponeringer." },
} satisfies Record<OverviewMetricKey, MetricDescription>;
const defaultMetrics: OverviewMetricKey[] = ["roas", "revenue", "orders", "impressions", "averagePurchaseValue", "shopRevenue", "storeVisits", "clicks"];
const allWidgets = [
  { id: "trend", label: "Udvikling i resultater", size: "wide", visible: true },
  { id: "actions", label: "Dagens handlinger", size: "narrow", visible: true },
  { id: "campaigns", label: "Kampagner, jeg følger", size: "full", visible: true },
  { id: "seo", label: "SEO-tjek", size: "half", visible: true },
  { id: "sources", label: "Datastatus", size: "full", visible: true },
];
type Widget = typeof allWidgets[number];

function normalizeWidgets(value: unknown): Widget[] {
  const saved = array<Widget>(value).flatMap((widget) => {
    const current = allWidgets.find(({ id }) => id === widget.id);
    return current ? [{ ...widget, label: current.label }] : [];
  });
  return [...saved, ...allWidgets.filter(({ id }) => !saved.some((widget) => widget.id === id))];
}

function amount(metric: Data) {
  return metric.value ?? metric.observedSubtotal;
}

function awaitsOrderData(metric: Data) {
  return amount(metric) == null && metric.reason === "missing_source";
}

export function Overview() {
  const { href, filters, scope, asOf, mode } = useWorkspace();
  const router = useRouter();
  const response = useLoad<Data>(scoped("/overview", scope));
  const preferences = useLoad<Collection>("/settings");
  const layouts = rows(preferences.data).filter(({ data, archivedAt }) => data.kind === "layout" && data.route === "overview" && !archivedAt);
  const [activeLayout, setLayout] = useState("");
  const [layoutDialog, setLayoutDialog] = useState(false);
  const editFromSettings = filters.get("layout") === "edit";
  const showLayout = layoutDialog || editFromSettings;
  const [detail, setDetail] = useState<string | null>(null);
  const [noteDialog, setNoteDialog] = useState(false);
  const [noteSaved, setNoteSaved] = useState(false);
  const active = layouts.find(({ id }) => id === activeLayout);
  const savedDefault = layouts.find(({ data }) => data.active === true);
  const layout = active ?? (activeLayout ? undefined : savedDefault);
  const metrics = object(response.data?.metrics);
  const hasMetric = (key: string) => amount(object(metrics[key])) != null;
  const ga4Revenue = object(metrics.observedRevenue);
  const needsOrderData = awaitsOrderData(object(metrics.revenue));
  const suggestedMetrics = defaultMetrics.map((key) => {
    if (key === "revenue" && mode !== "demo" && !hasMetric(key) && hasMetric("observedRevenue")) return "observedRevenue";
    if (key === "orders" && mode !== "demo" && !hasMetric(key) && hasMetric("observedTransactions")) return "observedTransactions";
    return key;
  });
  const displayed = array<string>(layout?.data.metrics).filter((key) => key in metricDescriptions);
  const widgets = normalizeWidgets(layout?.data.widgets);
  const portfolio = useLoad<CampaignPortfolio>(
    widgets.some(({ id, visible }) => id === "campaigns" && visible) ? scoped("/campaigns/portfolio", scope) : null,
  );
  const daily = array<Data>(response.data?.daily);

  const record = response.data;
  const adPerformance = object(record?.adPerformance);
  const adBasis = string(adPerformance.label);
  const isPurchase = adPerformance.isPurchase === true;
  const adCoverage = adPerformance.matchedDays && adPerformance.matchedDays !== adPerformance.expectedDays
    ? `${adPerformance.matchedDays} af ${adPerformance.expectedDays} dage` : undefined;
  const unknownWindow = object(adPerformance.basis).window === "ukendt";
  const roasTitle = isPurchase ? "Købs-ROAS" : "Tilskrevet ROAS";
  const chartMetric = daily.some((row) => row.roas != null) ? "roas"
    : daily.some((row) => row.observedRevenue != null) ? "observedRevenue" : "revenue";
  const chartTitle = chartMetric === "roas" ? roasTitle : metricDescriptions[chartMetric].label;
  const chartSubtitle = chartMetric === "roas" ? [adBasis, "værdi pr. annoncekrone", adCoverage].filter(Boolean).join(" · ") : "Omsætning pr. dag";
  const actions = rows(record?.actions).slice(0, 5);
  const seoChecks = rows(record?.seo).filter(({ kind, data }) => kind === "seo_check" && data.status === "planned").slice(0, 3);
  const connections = rows(record?.connections);
  const notes = rows(record?.notes);
  const noBreakdown = Object.entries(object(record?.supportedFilters)).filter(([, available]) => available === false).map(([key]) => ({ product: "produkt", market: "marked", channel: "kanal" })[key] ?? key);
  const dataProblems = connections.filter(({ data }) => {
    const status = string(data.status);
    const config = object(data.config);
    return Boolean(data.lastErrorCode) || connectionProblems.has(status) ||
      (status === "not_configured" && (data.required === true || config.activated === true));
  });
  const hasDataProblems = dataProblems.length > 0 || noBreakdown.length > 0;
  const panels: Record<string, ReactNode> = {
    trend: <Card className="trend-card" title={chartTitle} subtitle={chartSubtitle} action={<Link className="button small" href={href("/budget")}>Åbn økonomi<ArrowUpRight size={14} aria-hidden /></Link>}>
      {daily.some((row) => row[chartMetric] != null) ? <DailyChart data={daily} metric={chartMetric} label={chartTitle} currency={string(object(metrics[chartMetric]).unit, "DKK")} />
        : <Empty title="Der mangler resultattal for perioden" action={<Link className="button small" href={href("/connections")}>Se forbindelser</Link>} />}
    </Card>,
    actions: <TodayActions actions={actions} refresh={response.reload} />,
    campaigns: <FollowedCampaigns portfolio={portfolio} />,
    seo: <Card title="SEO-tjek" subtitle="Sider du har planlagt at tjekke" action={<Link className="text-button" href={href("/seo")} aria-label="Åbn SEO-kalender"><ArrowUpRight size={17} aria-hidden /></Link>}>
      {seoChecks.length ? <ul className="preview-list">{seoChecks.map((entry) => <li key={entry.id}>
        <CalendarClock size={15} aria-hidden /><Link href={href("/seo", { id: entry.id, kind: "check" })}>{title(entry)}</Link>
        <span>{dateText(entry.data.scheduledDate)}</span>
      </li>)}</ul> : <p className="muted">Der er ingen planlagte sidetjek.</p>}
    </Card>,
    sources: hasDataProblems ? <DataHealth problems={dataProblems} missingBreakdowns={noBreakdown} /> : null,
  };

  return <>
    <PageHeader title="Mit overblik" description="I dag og i går øverst. Herunder resultater, fulgte kampagner og handlinger for den valgte periode." action={<div className="button-row">
      <button className="button" onClick={() => { setNoteSaved(false); setNoteDialog(true); }}><NotebookPen size={15} aria-hidden /><span>Dagsnotat</span></button>
      <button className="button primary" onClick={() => setLayoutDialog(true)}><SlidersHorizontal size={15} aria-hidden /><span>Tilpas overblik</span></button>
    </div>} />
    <TodayBrief actions={actions} forecast={object(record?.forecast)} />
    <h2 className="section-label">Valgt periode · {dateText(scope.from, false)} – {dateText(scope.to)}</h2>
    {response.loading && !record ? <Loading /> : response.error ? <Fault error={response.error} retry={response.reload} /> : <>
      <div className="kpi-grid">{(displayed.length ? displayed : suggestedMetrics).map((key) =>
        <MetricCard key={key} name={key} metric={object(metrics[key])} change={object(object(record?.changes)[key])}
          basis={key === "roas" || key === "attributedValue" ? adBasis : undefined}
          partialLabel={key === "roas" ? adCoverage ?? (unknownWindow ? "Ukendt tilskrivningsvindue" : undefined) : undefined}
          label={key === "roas" && isPurchase ? roasTitle : undefined}
          ga4Revenue={key === "revenue" && needsOrderData ? ga4Revenue : undefined}
          data={daily.map((entry) => number(entry[key]))} onOpen={() => setDetail(key)} />)}</div>
      {!layout && <div className={styles.dashboardLead}>
        <div className="content-stack">{panels.trend}{panels.campaigns}</div>
        {panels.actions}
      </div>}
      <div className="widget-grid">
        {widgets.filter(({ visible, id }) => visible && panels[id] && (layout || !["trend", "actions", "campaigns"].includes(id))).map((widget) =>
          <div key={widget.id} className={"widget-" + widget.size}>{panels[widget.id]}</div>)}
        {notes.length > 0 && <div className="widget-full"><Card title="Dagsnotater"><ul className="preview-list">{notes.map((entry) => <li key={entry.id}><NotebookPen size={15} aria-hidden /><p className="text-block">{string(entry.data.text)}</p></li>)}</ul></Card></div>}
      </div>
    </>}
    <Drawer open={Boolean(detail)} onOpenChange={(open) => { if (!open) setDetail(null); }} title={detail === "roas" && isPurchase ? roasTitle : detail ? metricDescriptions[detail].label : "Datagrundlag"}>
      {detail && <div className="content-stack"><p>{metricDescriptions[detail].definition}</p>
        {needsOrderData && (detail === "revenue" || detail === "observedRevenue") &&
          <p>Nettoomsætning afventer ordre- og refusionsdata fra billetsystemet for den valgte periode.</p>}
        <Definition values={[
          { label: "Periode", value: dateText(scope.from) + " – " + dateText(scope.to) },
          ...((detail === "roas" || detail === "attributedValue") && adBasis ? [{ label: "Annoncegrundlag", value: adBasis }] : []),
          ...(detail === "roas" && unknownWindow ? [{ label: "Tilskrivningsvindue", value: "Fremgår ikke af rapporten" }] : []),
          ...(detail === "roas" && adCoverage ? [{ label: "Dage med både værdi og forbrug", value: adCoverage }] : []),
          { label: "Status", value: <Status value={object(metrics[detail]).status} label={detail === "revenue" && needsOrderData ? "Afventer ordredata" : undefined} /> },
        ]} />
        <Details data={metrics[detail]} />
        {detail === "revenue" && needsOrderData ? <Link className="button primary" href={href("/connections")}>Åbn data og forbindelser<ArrowRight size={15} aria-hidden /></Link>
          : <Link className="button primary" href={href(metricDescriptions[detail].path)}>Åbn relateret visning<ArrowRight size={15} aria-hidden /></Link>}
      </div>}
    </Drawer>
    <Drawer open={showLayout} onOpenChange={(open) => { setLayoutDialog(open); if (!open && editFromSettings) router.replace(href("/overview"), { scroll: false }); }} title="Tilpas overblik" description="Vælg nøgletal og gem rækkefølge, størrelse og synlighed for dine kort.">
      {showLayout && <LayoutEditor key={layout?.id ?? "default"} layouts={layouts} selected={layout} suggestedMetrics={suggestedMetrics} onSelected={(id) => setLayout(id || "default")} onSaved={(entry) => { setLayout(entry.id); preferences.reload(); }} />}
    </Drawer>
    <Drawer open={noteDialog} onOpenChange={setNoteDialog} title="Personligt dagsnotat">
      {noteSaved ? <div className="notice success" role="status"><CircleCheck size={17} aria-hidden />Dagsnotatet er gemt.</div>
        : <RecordEditor route="/notes" fields={[
          { name: "date", label: "Dato", type: "date", required: true, default: localDate(asOf ? new Date(asOf) : undefined) },
          { name: "text", label: "Notat", type: "textarea", required: true },
          { name: "objectId", label: "Relateret registrering", help: "Du kan bruge registreringens id fra dens visningsadresse." },
        ]} onSaved={() => { setNoteSaved(true); response.reload(); }} />}
    </Drawer>
  </>;
}

const connectionProblems = new Set([
  "partial", "stale", "missing", "incomplete", "withheld", "delayed", "forsinket", "failed", "error", "permission_denied", "missing_permission",
]);

function DataHealth({ problems, missingBreakdowns }: { problems: Entry[]; missingBreakdowns: string[] }) {
  const { href } = useWorkspace();
  const count = problems.length + Number(missingBreakdowns.length > 0);
  return <details className={styles.health}>
    <summary>Datastatus · {count} {count === 1 ? "problem" : "problemer"}</summary>
    <ul>
      {problems.map((entry) => <li key={entry.id}>
        <Link href={href("/connections", { id: entry.id })}>{title(entry)}</Link> · {entry.data.status === "missing_permission" ? "Mangler tilladelse" : statusLabel(entry.data.status)}
      </li>)}
      {missingBreakdowns.length > 0 && <li>Opdeling efter {missingBreakdowns.join(", ")} mangler i nogle kilder for perioden.</li>}
    </ul>
  </details>;
}

function TodayActions({ actions, refresh }: { actions: Entry[]; refresh: () => void }) {
  const { href, asOf } = useWorkspace();
  const [announcement, setAnnouncement] = useState("");
  return <Card title="Dagens handlinger" className="actions-card"
    action={<Link className="text-button" href={href("/actions")}>Se alle<ArrowRight size={14} aria-hidden /></Link>}>
    {actions.length ? <ul className={styles.todayActions}>{actions.map((entry) => {
      const urgent = isUrgentAction(entry, asOf);
      const isCampaign = entry.data.objectRoute === "/campaigns" && typeof entry.data.objectId === "string";
      const deadline = string(entry.data.dueDate);
      const summary = string(entry.data.description ?? entry.data.issue);
      return <li key={entry.id} className={styles.todayAction}>
        <Link href={href("/actions", { id: entry.id })} className={styles.actionSummary}>
          <span className={urgent ? "action-icon urgent" : "action-icon"}>{deadline ? <CalendarClock size={17} aria-hidden /> : <ClipboardCheck size={17} aria-hidden />}</span>
          <span><strong>{title(entry)}</strong>{summary && <small>{summary}</small>}</span>
          <ArrowUpRight size={15} aria-hidden />
        </Link>
        <div className={styles.actionControlRow}>
          <div className={styles.actionMeta}>
            {urgent ? <Status value="critical" label="Haster" /> : <span>Kan vente</span>}
            {deadline && <time dateTime={deadline}>Frist {dateText(deadline, false)}</time>}
            {isCampaign && <Link className="text-button" href={href("/campaigns", { id: string(entry.data.objectId) })}>Åbn kampagnen<ArrowUpRight size={13} aria-hidden /></Link>}
          </div>
          <ActionStatusControl entry={entry} refresh={refresh} onSaved={(saved) => setAnnouncement(`${title(saved)} · ${statusLabel(saved.data.status)}`)} />
        </div>
      </li>;
    })}</ul> : <Empty title="Ingen aktuelle handlinger" action={<Link className="button small" href={href("/actions", { new: "1" })}>Opret handling</Link>} />}
    <span className="visually-hidden" role="status">{announcement}</span>
  </Card>;
}

function FollowedCampaigns({ portfolio }: { portfolio: ReturnType<typeof useLoad<CampaignPortfolio>> }) {
  const { href } = useWorkspace();
  const campaigns = (portfolio.data?.items ?? []).filter((entry) => entry.following && entry.status === "active");
  return <Card title="Kampagner, jeg følger" subtitle={campaigns.length ? `${campaigns.length} aktive` : undefined}
    action={<Link className="text-button" href={href("/campaigns", { following: campaigns.length ? "true" : undefined })}>
      {campaigns.length ? "Administrér fulgte" : "Vælg kampagner"}<ArrowUpRight size={14} aria-hidden />
    </Link>}>
    {portfolio.loading && !portfolio.data ? <Loading /> : portfolio.error ? <Fault error={portfolio.error} retry={portfolio.reload} /> : campaigns.length ?
      <ul className={styles.trackedCampaigns}>{campaigns.map((entry) => <FollowedCampaign key={entry.id} campaign={entry} />)}</ul>
      : <p className="muted">Ingen fulgte, aktive kampagner i den valgte visning. Vælg Følg ved de kampagner, du vil se her.</p>}
  </Card>;
}

function FollowedCampaign({ campaign }: { campaign: CampaignItem }) {
  const { href } = useWorkspace();
  const { metrics, channelLabel, accountLabel, tracking } = campaign;
  const currency = string(metrics.currency, "DKK");
  const tracked = tracking === "utm";
  const values = tracked ? [
    ["Sessioner", count(metrics.sessions)],
    ["Køb (web)", count(metrics.purchases)],
    ["Købsværdi (web)", money(metrics.webRevenue, currency)],
  ] : [
    ["Platformkonverteringer", count(metrics.conversions, 1)],
    [metrics.attributedRoas != null ? "Tilskrevet ROAS" : campaign.funding === "grant_credit" ? "Grants-kredit" : "Annonceforbrug",
      metrics.attributedRoas != null ? multiple(metrics.attributedRoas) : money(metrics.spend, currency)],
    ["Klik", count(metrics.clicks)],
  ];
  return <li className={styles.trackedCampaign}>
    <div>
      <Link href={href("/campaigns", { id: campaign.id })}>{title(campaign)}</Link>
      <small>{[channelLabel, accountLabel, tracked ? "UTM-måling" : null].filter(Boolean).join(" · ")}</small>
      {connectionProblems.has(string(metrics.coverage)) && <small>{statusLabel(metrics.coverage)}</small>}
    </div>
    <dl>{values.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
  </li>;
}

function multiple(value: unknown) {
  return value == null ? "—" : count(value, 2) + "×";
}

function MetricCard({ name, metric, change, ga4Revenue, data, onOpen, basis, partialLabel, label = metricDescriptions[name].label }: {
  name: string; metric: Data; change: Data; ga4Revenue?: Data; data: Array<number | null>; onOpen: () => void; basis?: string; label?: string; partialLabel?: string;
}) {
  const { icon: Icon } = metricDescriptions[name];
  const changeValue = number(change.relative ?? change.percent ?? change.relativeChange ?? change.percentage ?? change.percentChange);
  const value = amount(metric);
  const awaitOrders = name === "revenue" && awaitsOrderData(metric);
  const alternateAmount = ga4Revenue ? amount(ga4Revenue) : null;
  const unit = string(metric.unit);
  const render = /^[A-Z]{3}$/.test(unit) ? money(value, unit, name === "averagePurchaseValue" ? 2 : 0) : unit === "ratio" ? pct(value)
    : unit === "multiple" ? multiple(value) : unit === "%" || unit === "percent"
      ? count(value, 2) + (value == null ? "" : " %") : count(value, name === "storeVisits" ? 1 : 0);
  const presentData = data.filter((point): point is number => point !== null);
  return <button className="metric-card" onClick={onOpen} aria-label={label + " – vis datagrundlag"}>
    <span className="metric-head"><span className="metric-icon"><Icon size={17} aria-hidden /></span><span>{label}</span><ArrowUpRight size={15} aria-hidden /></span>
    <span className="metric-number">{render}</span>
    <span className="metric-bottom">
      {value != null && changeValue !== null && changeValue !== 0 ? <span className="metric-change">{changeValue > 0 ? <ArrowUpRight size={13} aria-hidden /> : <ArrowDownRight size={13} aria-hidden />}{pct(changeValue)}</span>
        : <span>{metric.status === "partial" && metric.observedSubtotal != null ? partialLabel ?? (name === "roas" || name === "averagePurchaseValue" ? "For dage med tal" : "Delsum") : metric.status === "ok" || metric.status === "complete" ? "Komplet dækning"
          : <Status value={metric.status ?? "missing"} label={awaitOrders ? "Afventer ordredata" : undefined} />}</span>}
      {presentData.length > 2 && <span className="sparkline" aria-hidden><ResponsiveContainer width="100%" height="100%"><ComposedChart data={presentData.map((value) => ({ value }))}>
        <Line isAnimationActive={false} type="monotone" dataKey="value" stroke="var(--chart-primary)" strokeWidth={1.5} dot={false} />
      </ComposedChart></ResponsiveContainer></span>}
    </span>
    {basis && <small className="muted">{basis}</small>}
    {ga4Revenue && alternateAmount != null && <small className="muted">Købsomsætning i GA4 · {money(alternateAmount, string(ga4Revenue.unit), 2)}
      {ga4Revenue.status === "partial" && " · delsum"}</small>}
  </button>;
}

export function DailyChart({ data, metric = "spend", label = "Observeret forbrug", currency = "DKK" }: {
  data: Data[]; metric?: "spend" | "roas" | "observedRevenue" | "revenue"; label?: string; currency?: string;
}) {
  const values = useMemo(() => data.map((entry) => ({
    date: string(entry.date ?? entry.week), actual: number(entry[metric]),
    plan: metric === "spend" ? number(entry.plan ?? entry.planned ?? entry.plannedSpend) : null,
  })), [data, metric]);
  const hasPlan = values.some((value) => value.plan !== null);
  return <figure className="chart-figure">
    <div className="chart-legend"><span><i />{label}</span>{hasPlan && <span><i className="chart-plan" />Planlagt forbrug</span>}</div>
    <div className="daily-graph" aria-label={"Graf over " + (metric === "spend" ? "medieforbrug" : label)} role="img"><ResponsiveContainer width="100%" height="100%" minWidth={0}>
      <ComposedChart data={values} margin={{ top: 10, left: 5, right: 8, bottom: 0 }}>
        <CartesianGrid vertical={false} stroke="var(--line-soft)" strokeDasharray="3 3" />
        <XAxis dataKey="date" tickFormatter={(value) => dateText(value, false)} axisLine={false} tickLine={false} minTickGap={30} tick={{ fontSize: 12, fill: "var(--muted)" }} />
        <YAxis tickFormatter={(value) => metric === "roas" ? multiple(value) : count(value >= 1000 ? value / 1000 : value, 1) + (value >= 1000 ? " t." : "")} width={51} axisLine={false} tickLine={false} tick={{ fontSize: 12, fill: "var(--muted)" }} />
        <Tooltip labelFormatter={(value) => dateText(value)} formatter={(value, key) => [metric === "roas" ? multiple(value) : money(value, currency), key === "plan" ? "Planlagt forbrug" : label]}
          contentStyle={{ background: "var(--surface)", color: "var(--ink)", borderColor: "var(--line)", borderRadius: 8, fontSize: 13 }} />
        <Area isAnimationActive={false} dataKey="actual" type="monotone" stroke="var(--chart-primary)" fill="var(--chart-area)" strokeWidth={2} dot={metric !== "spend" && values.length <= 31} />
        {hasPlan && <Line isAnimationActive={false} dataKey="plan" type="monotone" stroke="var(--chart-secondary)" strokeWidth={1.5} strokeDasharray="5 5" dot={false} />}
      </ComposedChart>
    </ResponsiveContainer></div>
  </figure>;
}

function LayoutEditor({ layouts, selected, suggestedMetrics, onSelected, onSaved }: { layouts: Entry[]; selected?: Entry; suggestedMetrics: string[]; onSelected: (id: string) => void; onSaved: (value: Entry) => void }) {
  const [name, setName] = useState(string(selected?.data.name, "Mit overblik"));
  const [widgets, setWidgets] = useState(normalizeWidgets(selected?.data.widgets));
  const [metrics, setMetrics] = useState(array<string>(selected?.data.metrics).length ? array<string>(selected?.data.metrics) : suggestedMetrics);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error>();
  const [notice, setNotice] = useState("");
  function move<T>(values: T[], index: number, shift: number, update: (values: T[]) => void) {
    if (index + shift < 0 || index + shift >= values.length) return;
    const next = [...values];
    [next[index], next[index + shift]] = [next[index + shift], next[index]];
    update(next);
  }
  async function save(copy = false) {
    setSaving(true);
    setError(undefined);
    try {
      const entry = !copy && selected ? selected : undefined;
      const legacyWidgets = array<Widget>(entry?.data.widgets).filter((widget) => !allWidgets.some(({ id }) => id === widget.id));
      const payload = { kind: "layout", route: "overview", active: true, name, widgets: [...widgets, ...legacyWidgets], metrics };
      const { data } = await request<Entry>(entry ? "/settings/" + entry.id : "/settings", {
        method: entry ? "PATCH" : "POST", body: entry ? { ...payload, version: entry.version } : payload,
      });
      for (const entry of layouts.filter(({ data }) => data.active === true)) {
        if (entry.id !== data.id) await request("/settings/" + entry.id, { method: "PATCH", body: { version: entry.version, active: false } });
      }
      onSaved(data);
      setNotice("Layoutet er gemt.");
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Layoutet kunne ikke gemmes."));
    } finally {
      setSaving(false);
    }
  }
  return <div className="content-stack">
    <label className="field"><span>Gemt layout</span><select value={selected?.id ?? ""} onChange={(event) => onSelected(event.target.value)}><option value="">Standardlayout</option>
      {layouts.map((layout) => <option key={layout.id} value={layout.id}>{title(layout)}</option>)}</select></label>
    <label className="field"><span>Navn på layout</span><input value={name} onChange={(event) => setName(event.target.value)} /></label>
    <fieldset className="choice-list"><legend>Valgte KPI’er</legend>
      {Object.entries(metricDescriptions).sort(([left], [right]) => (metrics.indexOf(left) + metrics.length + 1) % (metrics.length + 1) - (metrics.indexOf(right) + metrics.length + 1) % (metrics.length + 1)).map(([key, value]) => <div className="arrange-row" key={key}>
        <label><input type="checkbox" checked={metrics.includes(key)} onChange={(event) => setMetrics(event.target.checked ? [...metrics, key] : metrics.filter((item) => item !== key))} />{value.label}</label>
        {metrics.includes(key) && <MoveButtons label={value.label} index={metrics.indexOf(key)} total={metrics.length} move={(shift) => move(metrics, metrics.indexOf(key), shift, setMetrics)} />}
      </div>)}</fieldset>
    <fieldset className="choice-list"><legend>Kort</legend>
      {widgets.map((widget, index) => <div className="arrange-row" key={widget.id}>
        <label><input type="checkbox" checked={widget.visible} onChange={(event) => setWidgets(widgets.map((value) => value.id === widget.id ? { ...value, visible: event.target.checked } : value))} />{widget.label}</label>
        <select aria-label={"Størrelse på " + widget.label} value={widget.size} onChange={(event) => setWidgets(widgets.map((value) => value.id === widget.id ? { ...value, size: event.target.value } : value))}>
          <option value="narrow">Smal</option><option value="half">Halv</option><option value="wide">Bred</option><option value="full">Fuld</option>
        </select>
        <MoveButtons label={widget.label} index={index} total={widgets.length} move={(shift) => move(widgets, index, shift, setWidgets)} />
      </div>)}</fieldset>
    {error && <Fault error={error} />}
    {notice && <p className="notice success" role="status">{notice}</p>}
    <div className="button-row"><button className="button" onClick={() => { setWidgets(allWidgets); setMetrics(suggestedMetrics); setNotice("Standardvalg er genskabt. Gem layoutet for at beholde dem."); }}><LayoutGrid size={15} aria-hidden />Gendan standard</button>
      <button className="button" onClick={() => save(true)} disabled={saving || !name.trim() || !metrics.length}>Gem som nyt</button>
      <button className="button primary" onClick={() => save()} disabled={saving || !name.trim() || !metrics.length}><Save size={15} aria-hidden />Gem layout</button></div>
  </div>;
}

function MoveButtons({ label, index, total, move }: { label: string; index: number; total: number; move: (shift: number) => void }) {
  return <span className="button-row"><button type="button" className="icon-button" disabled={index === 0} aria-label={"Flyt " + label + " op"} onClick={() => move(-1)}><ArrowUp size={14} aria-hidden /></button>
    <button type="button" className="icon-button" disabled={index === total - 1} aria-label={"Flyt " + label + " ned"} onClick={() => move(1)}><ArrowDown size={14} aria-hidden /></button></span>;
}
