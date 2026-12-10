"use client";

import Link from "next/link";
import { ArrowRight, CircleAlert } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import type { Metric } from "../../domain/metrics";
import type { ChannelEconomyResult } from "../../server/channel-economy";
import type { PurchaseDataset } from "../../server/purchase-journeys";
import { count, dateText, money, number, pct, scoped, useLoad } from "../api";
import { Card, DataTable, Definition, Empty, Fault, Loading, Status } from "../primitives";
import { useWorkspace } from "../workspace";
import { economyColumnSettings } from "./economy-view-settings";
import { useViewColumns } from "./view-column-settings";
import styles from "./channel-economy.module.css";

type Channel = ChannelEconomyResult["channels"][number];
type AttributedValue = Channel["attribution"][number];
type MetricPresentation = "multiple" | "percent";
type MediaColumn = "spend" | "clicks" | "impressions" | "ctr" | "cpc";
type ChannelColumn = typeof economyColumnSettings.options[number]["id"];

function metricText(metric: Metric, presentation?: MetricPresentation) {
  const amount = metric.value ?? metric.observedSubtotal;
  if (amount == null) return "—";
  if (presentation === "multiple") return `${count(amount, 2)}×`;
  if (presentation === "percent") return pct(amount, 2);
  if (/^[A-Z]{3}$/.test(metric.unit)) return money(amount, metric.unit);
  const cpc = /^([A-Z]{3})\/click$/.exec(metric.unit);
  if (cpc) return money(amount, cpc[1], 2);
  return count(amount, metric.unit === "conversions" ? 2 : 0);
}

function coverageText(metric: Metric, presentation?: MetricPresentation) {
  if (metric.reason === "unsupported_dimension") return "Opdeling mangler";
  if (metric.reason === "overlapping_business_sources") return "Kilderne kan overlappe";
  if (metric.reason === "incompatible_tax_basis") return "Forskelligt momsgrundlag";
  if (metric.reason === "unknown_currency") return "Valuta mangler";
  if (metric.reason === "unknown_attribution_window") return "Attributionsvindue mangler";
  if (metric.reason === "unaligned_reporting_date") return "Rapportdato kan ikke afstemmes";
  if (metric.reason === "incompatible_measurement") return "Målegrundlag varierer";
  if (metric.reason === "zero_denominator") return presentation === "multiple" ? "Intet annonceforbrug"
    : presentation === "percent" ? "Ingen visninger" : "Ingen klik";
  if (metric.status === "partial" && metric.observedSubtotal != null) return "Observeret delsum";
  return undefined;
}

function Measure({ metric, statusLabel, presentation }: { metric: Metric; statusLabel?: string; presentation?: MetricPresentation }) {
  return <span className={styles.measure}><strong>{metricText(metric, presentation)}</strong>
    {metric.status !== "ok" && <Status value={metric.status} label={statusLabel ?? coverageText(metric, presentation)} />}</span>;
}

const attributionActions: Record<string, string> = {
  "google_ads.conversions": "Google Ads-konverteringer",
  "offsite_conversion.fb_pixel_purchase": "Meta-pixelkøb",
  ticket_purchase: "Billetkøb", purchase: "Køb",
};
const dateAxes: Record<string, string> = {
  interaction: "dato for klik eller visning", impression: "visningsdato", conversion: "dato for konvertering", conversion_date: "dato for konvertering",
  source_DateStart: "Metas rapportdato", source_segments_date: "Googles rapportdato", unknown: "ukendt datoakse",
};
function attributionWindow(value: string) {
  const window = /^(\d+)d$/.exec(value);
  const explicitWindow = /^(\d+)_dages_(klik|visning)$/.exec(value);
  if (explicitWindow) return `${explicitWindow[1]} dage efter ${explicitWindow[2]}`;
  if (window) return `${window[1]} ${window[1] === "1" ? "dag" : "dage"}`;
  if (["unknown", "ukendt", ""].includes(value)) return "ukendt vindue";
  if (value === "unified_ad_set_window") return "annoncesættets vindue";
  return value.replaceAll("_", " ");
}

function attributionDescription(row: AttributedValue) {
  const action = attributionActions[row.action] ?? row.action.replaceAll("_", " ");
  const dateAxis = ["conversion", "conversion_date"].includes(row.dateBasis) && ["purchase", "ticket_purchase", "offsite_conversion.fb_pixel_purchase"].includes(row.action)
    ? "købsdato" : dateAxes[row.dateBasis] ?? row.dateBasis.replaceAll("_", " ");
  return `${action} · ${attributionWindow(row.window)} · ${dateAxis}`;
}

function attributedCell(row: Channel, metric: "value" | "conversions" | "roas") {
  return row.attribution.length > 0 ? <ul className={styles.valuations}>
    {row.attribution.map(item => <li key={item.id}><Measure metric={item[metric]} presentation={metric === "roas" ? "multiple" : undefined} />
      <small>{attributionDescription(item)}</small></li>)}
  </ul> : <span className="muted">Ingen registrerede resultater</span>;
}

const accountColumn: ColumnDef<Channel, unknown> = {
  id: "channel", header: "Kanal og konto", accessorFn: row => `${row.channel} ${row.accountLabel}`, cell: ({ row: { original } }) =>
    <span className={styles.measure}><strong>{original.channel}</strong><small>{original.accountLabel}</small></span>,
};

function mediaColumn(id: MediaColumn, header: string): ColumnDef<Channel, unknown> {
  return { id, header, accessorFn: row => number(row[id].value ?? row[id].observedSubtotal) ?? undefined, sortUndefined: "last",
    cell: ({ row: { original } }) => <Measure metric={original[id]} presentation={id === "ctr" ? "percent" : undefined} /> };
}

const channelColumns = new Map<string, ColumnDef<Channel, unknown>>(economyColumnSettings.options.map(({ id, label }: { id: ChannelColumn; label: string }) => {
  if (id === "roas" || id === "conversions" || id === "attribution") {
    return [id, { id, header: label, enableSorting: false, cell: ({ row: { original } }) => attributedCell(original, id === "attribution" ? "value" : id) }];
  }
  return [id, mediaColumn(id, label)];
}));

const creditColumns: ColumnDef<Channel, unknown>[] = [
  accountColumn, mediaColumn("spend", "Kreditforbrug"), channelColumns.get("attribution")!,
];

function utmFigures(dataset: PurchaseDataset) {
  const revenue = dataset.webRevenue.value ?? dataset.webRevenue.subtotal;
  const purchases = dataset.purchases.value ?? dataset.purchases.subtotal;
  if (revenue == null && purchases == null) return "Mangler købsdata";
  const parts = [purchases == null ? "" : `${count(purchases)} køb`, revenue == null ? "" : money(revenue, dataset.currency)].filter(Boolean);
  return parts.join(" · ") + (dataset.webRevenue.subtotal !== null || dataset.purchases.subtotal !== null ? " · delsum" : "");
}

export function ChannelEconomy() {
  const { scope, href } = useWorkspace();
  const { settingKind, options, defaults, id } = economyColumnSettings;
  const selected = useViewColumns(settingKind, options, defaults);
  const columns = [accountColumn, ...selected.map(column => channelColumns.get(column)!)];
  const response = useLoad<ChannelEconomyResult>(scoped("/economy/channels", scope));
  if (response.error) return <Fault error={response.error} retry={response.reload} />;
  const data = response.data;
  if (!data) return <Loading>Henter økonomi for perioden…</Loading>;
  const cash = data.channels.filter(row => row.funding === "cash");
  const credits = data.channels.filter(row => row.funding === "grant_credit");
  const selectedPeriod = `${dateText(data.scope.from)} – ${dateText(data.scope.to)}`;
  const needsOrderData = data.business.revenue.reason === "missing_source";
  return <div className="content-stack">
    <Card title="Digitale kanaler" subtitle={selectedPeriod} action={<div className="button-row">
      <Link className="button small" href={`${href("/settings")}#${id}`}>Tilpas kolonner</Link>
      <Link className="button small" href={href("/campaigns")}>Se kampagner<ArrowRight size={14} aria-hidden /></Link>
    </div>}>
      {cash.length > 0 ? <>
        <div className={styles.totals} aria-label="Samlet registreret annonceforbrug">
          <span>Annonceforbrug i perioden</span>
          {data.cashTotals.length ? data.cashTotals.map(metric => <Measure key={metric.unit} metric={metric} />) : <span>Ukendt valuta</span>}
        </div>
        <div className={styles.channelTable}><DataTable data={cash} columns={columns} caption="Annonceresultater pr. kanal og konto" customizable={false} /></div>
        {selected.some(column => ["roas", "conversions", "attribution"].includes(column)) && <p className={styles.hint}>
          Tilskrevne resultater følger annonceplatformens handling, vindue og rapportdato. Den samme konvertering kan indgå i flere opgørelser.
          {selected.includes("roas") && " Tilskrevet ROAS viser tilskrevet værdi pr. krone annonceforbrug i samme opgørelse."}
        </p>}
      </> : <Empty title="Der mangler digitalt annonceforbrug" action={<Link className="button small" href={href("/connections")}>Se datakilder</Link>}>Tilslut en annoncekilde eller importér omkostninger for den valgte periode.</Empty>}
    </Card>
    {data.purchaseRoas && <Card title="Købs-ROAS" subtitle={`Google Ads B2C · ${attributionWindow(data.purchaseRoas.window)} · Googles rapportdato`}>
      <Definition values={[
        { label: "Tilskrevet købsværdi pr. krone brugt", value: <Measure metric={data.purchaseRoas.roas} presentation="multiple" statusLabel="Delvis dækning" /> },
        { label: "Værdi af tilskrevne køb", value: money(data.purchaseRoas.roas.numerator, data.purchaseRoas.currency) },
        { label: "Annonceforbrug på samme dage", value: money(data.purchaseRoas.roas.denominator, data.purchaseRoas.currency) },
        { label: "Dage med sammenlignelige tal", value: `${count(data.purchaseRoas.days)} af ${count(data.purchaseRoas.periodDays)}` },
      ]} />
    </Card>}
    {data.highlight && <div className="notice attention"><CircleAlert size={18} aria-hidden />
      {data.highlight.type === "plan" ? <div><strong>{data.highlight.label}</strong><p>Forbruget ligger over planen i perioden.</p>
        <Link className="text-button" href={href("/budget", { id: data.highlight.id })}>Gennemgå budgetplanen<ArrowRight size={13} aria-hidden /></Link></div>
        : <div><strong>{data.highlight.label} · {data.highlight.account}</strong><p>Forbruget mangler fuld datadækning for perioden.</p>
          <Link className="text-button" href={href("/connections")}>Kontrollér datakilden<ArrowRight size={13} aria-hidden /></Link></div>}
    </div>}
    <div className="panel-grid three">
      <Card title="Budgetoverblik" subtitle="Aktive digitale medieplaner i perioden">
        {data.budget.needsReview ? <p className="muted">Gennemgå overlappende budgetplaner, før du sammenholder samlet plan og forbrug.</p>
          : data.budget.totals.length ? data.budget.totals.map(total => <Definition key={total.currency} values={[
            { label: "Planlagt forbrug", value: money(total.planned, total.currency) },
            { label: "Forbrug i budgetternes afgrænsning", value: <Measure metric={total.spend} /> },
            { label: "Forbrug minus plan", value: money(total.variance, total.currency) },
            { label: "Planer", value: total.plans.length === 1 ? <Link className="text-button" href={href("/budget", { id: total.plans[0].id })}>{total.plans[0].name}</Link> : count(total.plans.length) },
          ]} />) : <p className="muted">Ingen budgetplan matcher periodens valgte filtre. Du kan oprette og redigere planer nedenfor.</p>}
      </Card>
      <Card title="Registreret billetsalg" subtitle="Ordrer og refunderinger fra billetsystemet">
        <Definition values={[
          { label: "Nettoomsætning", value: <Measure metric={data.business.revenue} statusLabel={needsOrderData ? "Afventer ordredata" : undefined} /> },
          { label: "Ordrer", value: <Measure metric={data.business.orders} /> },
        ]} />
        {needsOrderData && <Link className="text-button" href={href("/connections")}>Se muligheder for ordreimport<ArrowRight size={13} aria-hidden /></Link>}
      </Card>
      <Card title="Målt på hjemmesiden" subtitle="Registreret webadfærd i GA4" action={<Link className="button small" href={href("/journeys")}>Købsrejser<ArrowRight size={14} aria-hidden /></Link>}>
        <Definition values={[
          { label: "Købsomsætning i GA4", value: <Measure metric={data.web.revenue} /> },
          { label: "Transaktioner", value: <Measure metric={data.web.transactions} /> },
        ]} />
      </Card>
    </div>
    {credits.length > 0 && <Card title="Grants og annoncekredit" subtitle="Kredit og eventuel tilskrevet værdi pr. konto og valuta">
      <div className={styles.channelTable}><DataTable data={credits} columns={creditColumns} caption="Annoncekredit og tilskrevet værdi" customizable={false} /></div>
    </Card>}
    {data.utm.length > 0 && <Card title="Målt via UTM og QR" subtitle="Køb og omsætning målt i GA4 pr. sporing" action={<Link className="button small" href={href("/journeys")}>Se alle<ArrowRight size={14} aria-hidden /></Link>}>
      <ul className={styles.utmList}>{data.utm.slice(0, 6).map(dataset => <li key={dataset.id}>
        <Link className="text-button" href={href("/journeys", { purchaseDataset: dataset.id })}>{dataset.utm?.campaign}<ArrowRight size={13} aria-hidden /></Link>
        <small>{[dataset.utm?.source, dataset.utm?.medium, dataset.market, dataset.region].filter(Boolean).join(" · ")}</small>
        <strong>{utmFigures(dataset)}</strong>
      </li>)}</ul>
    </Card>}
  </div>;
}
