"use client";

import Link from "next/link";
import { ArrowRight, BellRing, CircleAlert, CircleCheck, Clock3, Copy, FileText, RefreshCw, TrendingDown, TrendingUp } from "lucide-react";
import { useState } from "react";
import { severityLabel, type AlertResult } from "../../domain/alerts";
import { digestSections, digestText } from "../../domain/digest";
import { budgetPace, formatValue, lowerFirst, type Pace, formatChange, type BriefMetric, type Signal, type Unit } from "../../domain/today";
import { object, string, useLoad, type Entry } from "../api";
import { Drawer, Empty, Fault } from "../primitives";
import { useWorkspace } from "../workspace";

type BriefData = {
  today: string; yesterday: string; yesterdayLabel: string; headline: string; asOf: string; mode: string;
  freshThrough: string | null; revenueSource: string | null;
  metrics: BriefMetric[]; signals: Signal[]; alerts?: AlertResult;
  live: { status: string; asOf: string; reason?: string; providers: Array<{ id: string; label: string; status: string; message?: string }> };
  timing?: Record<string, number>;
};

const primary = ["orders", "revenue", "spend", "cpa", "mer", "clicks"];
const metricLinks: Record<string, string> = { spend: "/budget", cpa: "/budget", mer: "/budget", clicks: "/campaigns", impressions: "/campaigns", orders: "/reports", revenue: "/reports", ctr: "/campaigns" };

function clock(value: string) {
  return new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Copenhagen" }).format(new Date(value));
}

function Change({ value, tone, compact = false }: { value: number | null; tone: string; compact?: boolean }) {
  if (value === null) return <span className="muted">—</span>;
  const Icon = value >= 0 ? TrendingUp : TrendingDown;
  const shown = Math.abs(value) < 0.05 ? "neutral" : tone;
  return <span className={`change change-${shown}`}>
    {!compact && <Icon size={13} aria-hidden />}{value >= 0 ? "+" : "−"}{formatChange(value)}
  </span>;
}

function Trend({ values, unit }: { values: Array<number | null>; unit: Unit }) {
  const present = values.filter((value): value is number => value !== null);
  if (present.length < 2) return <span className="muted">—</span>;
  const max = Math.max(...present), min = Math.min(...present);
  const points = values.map((value, index) => value === null ? null : `${(index / (values.length - 1)) * 100},${26 - ((value - min) / (max - min || 1)) * 22 - 2}`);
  const path = points.filter(Boolean).join(" ");
  return <svg className="today-trend" viewBox="0 0 100 26" preserveAspectRatio="none" role="img" aria-label={`Udvikling de seneste 14 dage, fra ${formatValue(present[0], unit)} til ${formatValue(present.at(-1)!, unit)}`}>
    <polyline points={path} fill="none" stroke="currentColor" strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
  </svg>;
}

/** Forsidens top: i dag, i går, hvad har ændret sig, og hvad skal jeg gøre. */
export function TodayBrief({ actions, forecast }: { actions: Entry[]; forecast?: Record<string, unknown> | null }) {
  const { href, trust, mode } = useWorkspace();
  const response = useLoad<BriefData>("/today");
  const [copied, setCopied] = useState(false);
  const [digestOpen, setDigestOpen] = useState(false);
  if (response.error) return <Fault error={response.error} retry={response.reload} />;
  const brief = response.data;
  if (!brief) return <section className="today today-loading" aria-busy="true" aria-label="Henter dagens tal"><div /><div /><div /></section>;
  const metrics = primary.map((key) => brief.metrics.find((metric) => metric.key === key)).filter((metric): metric is BriefMetric => Boolean(metric));
  const live = brief.live;
  const liveTime = live.status === "unavailable" ? null : clock(live.asOf);
  const pace = budgetPace(forecast);
  const todo = buildTodo(brief.signals, trust.attention, actions, href, pace, brief.alerts?.triggered ?? []);

  const alerts = brief.alerts?.triggered ?? [];
  const digest = { headline: brief.headline, asOf: brief.asOf, demo: mode === "demo", alerts, signals: brief.signals, todo, trustSummary: trust.summary, live };

  async function copySummary() {
    await navigator.clipboard?.writeText(digestText(digest)).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return <section className="today" aria-labelledby="today-title">
    <header className="today-head">
      <div>
        <p className="today-eyebrow">
          {mode === "demo" ? <span className="today-origin today-origin-demo">Demotal</span> : <span className="today-origin">Dagsbrief</span>}
          <span>Opdateret {clock(brief.asOf)}</span>
          {brief.freshThrough && <span>Historik til og med {new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" }).format(new Date(brief.freshThrough + "T12:00:00Z"))}</span>}
          {brief.timing && <span title="Serverens svartid for dagsbriefen. Gentagne visninger læses fra cache.">Svartid {Math.max(1, Object.values(brief.timing).reduce((sum, value) => sum + value, 0))} ms</span>}
        </p>
        <h2 id="today-title" className="today-headline">{brief.headline}</h2>
      </div>
      <div className="button-row">
        <button type="button" className="button small" onClick={() => setDigestOpen(true)}><FileText size={14} aria-hidden />Dagsopsummering</button>
        <button type="button" className="button small ghost" onClick={response.reload} aria-label="Hent dagens tal igen"><RefreshCw size={14} aria-hidden /></button>
      </div>
    </header>

    {alerts.length > 0 && <ul className="alert-strip" aria-label="Udløste alarmer">{alerts.map((alert) => <li key={alert.id} className={`alert-item alert-${alert.severity}`}>
      <BellRing size={15} aria-hidden />
      <span><strong>{alert.name}</strong> {alert.text}</span>
      <span className="alert-tag">{severityLabel(alert.severity)}{alert.standard ? " · standard" : ""}</span>
    </li>)}</ul>}

    <div className="today-body">
      <div className="today-ledger-wrap">
        {metrics.length ? <table className="today-ledger">
          <caption className="visually-hidden">Nøgletal i dag og i går</caption>
          <thead><tr>
            <th scope="col">Nøgletal</th>
            <th scope="col" className="num">I dag{liveTime ? <small>til kl. {liveTime}</small> : <small>live</small>}</th>
            <th scope="col" className="num">I går<small>{brief.yesterdayLabel}</small></th>
            <th scope="col" className="num">Mod normal<small>gns. samme ugedag</small></th>
            <th scope="col" className="num">Mod sidste uge</th>
            <th scope="col">14 dage</th>
          </tr></thead>
          <tbody>{metrics.map((metric) => <tr key={metric.key}>
            <th scope="row"><Link href={href(metricLinks[metric.key] ?? "/reports")}>{metric.label}</Link></th>
            <td className="num">{metric.today ? <>
              <strong className="today-live">{formatValue(metric.today.value, metric.unit)}</strong>
              {metric.today.comparisonSoFar !== null && metric.today.value !== null && metric.today.comparisonSoFar !== 0 &&
                <small className="muted">i går til samme tid {formatValue(metric.today.comparisonSoFar, metric.unit)}</small>}
            </> : <span className="muted" title={live.reason}>—</span>}</td>
            <td className="num"><strong>{formatValue(metric.yesterday.value, metric.unit)}</strong></td>
            <td className="num"><Change value={metric.yesterday.changeVsBaseline} tone={metric.yesterday.tone} />
              {metric.yesterday.baseline !== null && <small className="muted">{formatValue(metric.yesterday.baseline, metric.unit)}</small>}</td>
            <td className="num"><Change value={metric.yesterday.changeVsLastWeek} tone="neutral" compact /></td>
            <td className="today-trend-cell"><Trend values={metric.trend} unit={metric.unit} /></td>
          </tr>)}</tbody>
        </table> : <Empty title="Ingen tal for de seneste dage" action={<Link className="button small" href={href("/connections")}>Se forbindelser</Link>}>Når en kilde leverer data, vises i dag og i går her.</Empty>}
        {live.status === "unavailable" && <p className="today-note"><Clock3 size={14} aria-hidden />{live.reason}</p>}
        {live.status === "partial" && <p className="today-note"><CircleAlert size={14} aria-hidden />Nogle live-kilder svarede ikke: {live.providers.filter((provider) => provider.status === "error").map((provider) => provider.label).join(", ")}.</p>}
        {brief.revenueSource === "ga4" && <p className="today-note">Omsætning og ordrer er registrerede køb i GA4, fordi ordresystemets tal mangler for i går.</p>}
      </div>

      <div className="today-side">
        <div className="today-panel">
          <h3>Det har ændret sig</h3>
          {brief.signals.length ? <ul className="signal-list">{brief.signals.slice(0, 5).map((signal) => <li key={signal.metric} className={`signal signal-${signal.tone}`}>
            {signal.tone === "bad" ? <CircleAlert size={15} aria-hidden /> : signal.tone === "good" ? <TrendingUp size={15} aria-hidden /> : <Clock3 size={15} aria-hidden />}
            <span>{signal.text}</span>
          </li>)}</ul> : <p className="muted today-calm"><CircleCheck size={15} aria-hidden />Ingen usædvanlige udsving i går sammenlignet med samme ugedag.</p>}
        </div>
        {pace && <div className="today-panel">
          <h3>Budgettempo</h3>
          <Link className="pace" href={href("/budget", { id: pace.id })}>
            <span className="pace-head"><strong>{pace.name}</strong><span className={`change change-${pace.tone}`}>{pace.label}</span></span>
            <span className="pace-track" role="img" aria-label={`Brugt ${formatValue(pace.spend, "DKK")} af planlagt ${formatValue(pace.planned, "DKK")} til dato`}>
              <span className="pace-fill" style={{ width: `${Math.min(100, pace.ratio * 100 / 1.5)}%` }} />
              <span className="pace-mark" style={{ left: `${100 / 1.5}%` }} />
            </span>
            <small className="muted">Brugt {formatValue(pace.spend, "DKK")} · plan til dato {formatValue(pace.planned, "DKK")}{pace.projected !== null ? ` · skøn ved periodens slut ${formatValue(pace.projected, "DKK")} af ${formatValue(pace.budget, "DKK")}` : ""}</small>
          </Link>
        </div>}
        <div className="today-panel">
          <h3>Det skal du gøre</h3>
          {todo.length ? <ol className="todo-list">{todo.map((item) => <li key={item.key}>
            <Link href={item.href}><span>{item.text}</span><ArrowRight size={14} aria-hidden /></Link>
            {item.detail && <small>{item.detail}</small>}
          </li>)}</ol> : <p className="muted today-calm"><CircleCheck size={15} aria-hidden />Intet haster lige nu.</p>}
        </div>
      </div>
    </div>
    {brief.alerts && <p className="today-foot">
      {brief.alerts.usingStandard ? "Standardalarmer" : "Dine alarmer"}: {brief.alerts.checked} kontrolleret, {alerts.length} udløst
      {brief.alerts.unavailable.length > 0 && `, ${brief.alerts.unavailable.length} uden data`}. <Link href={href("/settings", { section: "alert" })}>{brief.alerts.usingStandard ? "Lav dine egne alarmer" : "Redigér alarmer"}</Link>
    </p>}

    <Drawer open={digestOpen} onOpenChange={setDigestOpen} title="Dagsopsummering" description={mode === "demo" ? "Demodata. Teksten er mærket, så den ikke kan forveksles med rigtige tal." : "Kopiér teksten til en mail eller Teams-besked. Appen sender intet selv."}>
      <div className="digest">
        {mode === "demo" && <p className="today-origin today-origin-demo">Demotal</p>}
        {digestSections(digest).map((section) => <section key={section.title}>
          <h3>{section.title}</h3>
          <ul>{section.lines.map((line, index) => <li key={index}>{line}</li>)}</ul>
        </section>)}
        <div className="button-row"><button type="button" className="button primary" onClick={copySummary}><Copy size={14} aria-hidden />{copied ? "Kopieret" : "Kopiér opsummering"}</button></div>
      </div>
    </Drawer>
  </section>;
}

type Todo = { key: string; text: string; detail?: string; href: string };

function buildTodo(signals: Signal[], attention: Array<{ id: string; label: string; note: string }>, actions: Entry[], href: (path: string, extra?: Record<string, string | undefined>) => string, pace: Pace | null, alerts: AlertResult["triggered"] = []): Todo[] {
  const items: Todo[] = [];
  for (const alert of alerts.filter((entry) => entry.severity === "critical").slice(0, 2)) {
    items.push({ key: "alert-" + alert.id, text: `Reagér på alarmen »${alert.name}«`, detail: alert.text, href: href(metricLinks[alert.metric] ?? "/campaigns") });
  }
  if (pace && pace.tone === "bad") {
    items.push({ key: "pace", text: `Justér budgettet ${pace.name}`, detail: `Forbruget er ${pace.label.toLowerCase()} til dato.`, href: href("/budget", { id: pace.id }) });
  }
  for (const source of attention.slice(0, 2)) {
    items.push({ key: "source-" + source.id, text: `Tjek ${source.label}`, detail: `${source.note}. Tal fra kilden kan være ufuldstændige.`, href: href("/connections", { id: source.id }) });
  }
  for (const signal of signals.filter((entry) => entry.tone === "bad").slice(0, 2)) {
    items.push({ key: "signal-" + signal.metric, text: `Undersøg ${lowerFirst(signal.label)}`, detail: signal.text, href: href(metricLinks[signal.metric] ?? "/campaigns") });
  }
  for (const action of actions.slice(0, 3)) {
    const data = object(action.data);
    items.push({ key: "action-" + action.id, text: string(data.title ?? data.name, "Handling"), detail: string(data.dueDate) ? `Frist ${new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" }).format(new Date(string(data.dueDate) + "T12:00:00Z"))}` : undefined, href: href("/actions", { id: action.id }) });
  }
  return items.slice(0, 5);
}
