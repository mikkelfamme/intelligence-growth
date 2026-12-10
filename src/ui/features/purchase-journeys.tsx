"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, CreditCard, MousePointer2, ShoppingBag } from "lucide-react";
import { useState } from "react";
import type { PurchaseDataset, purchaseJourneys } from "../../server/purchase-journeys";
import { count, dateText, money, number, pct, scoped, useLoad } from "../api";
import { Card, Definition, Empty, Fault, Loading, PageHeader } from "../primitives";
import { useWorkspace } from "../workspace";
import styles from "./purchase-journeys.module.css";

type PurchaseSummary = Awaited<ReturnType<typeof purchaseJourneys>>;
type Measurement = PurchaseDataset["sessions"];

const productNames: Record<string, string> = {
  day_ticket: "Dagsbilletter", membership: "Årskort", gift_card: "Gavekort", b2b: "B2B", event: "Arrangementer",
};
const countryNames: Record<string, string> = { DK: "Danmark", SE: "Sverige", DE: "Tyskland" };

function dimensions({ product, market, region }: PurchaseDataset) {
  return [product && (productNames[product] ?? product), market && (countryNames[market] ?? market), region].filter(Boolean).join(" · ");
}

function sourceName(source: string) {
  if (source === "ga4") return "GA4";
  if (source === "ga4_utm" || source === "import:ga4-utm") return "GA4 · UTM";
  return source.replace(/^import:/, "Filimport · ");
}

function datasetLabel(dataset: PurchaseDataset) {
  const { source, accountId, utm } = dataset;
  const main = utm ? `${utm.campaign} · ${utm.source} / ${utm.medium}` : `${sourceName(source)} · ${accountId}`;
  return [main, dimensions(dataset)].filter(Boolean).join(" · ");
}

function display(measurement: Measurement, currency?: string) {
  const value = measurement.value ?? measurement.subtotal;
  return currency ? money(value, currency) : count(value);
}

function DataCell({ measure }: { measure: Measurement }) {
  return measure.subtotal === null ? display(measure) : <>{display(measure)} <small className="muted">delsum</small></>;
}

function JourneyStages({ dataset }: { dataset: PurchaseDataset }) {
  const purchaseSessionsAvailable = dataset.purchaseSessions.coveredDays > 0;
  const steps = [
    { name: "Besøg på websitet", data: dataset.sessions, icon: MousePointer2, label: "Sessioner", share: null },
    { name: "Start på checkout", data: dataset.checkoutSessions, icon: CreditCard, label: "Sessioner med checkout", share: dataset.checkoutShare },
    { name: "Køb på websitet", data: purchaseSessionsAvailable ? dataset.purchaseSessions : dataset.purchases,
      icon: ShoppingBag, label: purchaseSessionsAvailable ? "Sessioner med køb" : dataset.utm ? "Registrerede køb" : "Registrerede webtransaktioner",
      share: dataset.purchaseShare },
  ];
  return <ol className={styles.steps} aria-label="Målte trin">
    {steps.map(({ name, data, icon: Icon, label, share }) => <li className={styles.step} key={name}>
      <span className={styles.icon}><Icon size={19} aria-hidden /></span>
      <h3>{name}</h3>
      <span className={styles.value}>{display(data)}</span>
      <span className="muted">{label}{data.subtotal !== null ? " · delsum" : ""}</span>
      {share === null && data.coveredDays === 0 && <span className={styles.missing}>Måling mangler</span>}
      {share !== null && <>
        <progress className={styles.share} max={1} value={number(share, 0) ?? 0} aria-hidden />
        <span className="muted">{pct(share)} af sessionerne</span>
      </>}
    </li>)}
  </ol>;
}

export function PurchaseJourneys() {
  const router = useRouter();
  const { scope, filters, href } = useWorkspace();
  const response = useLoad<PurchaseSummary>(scoped("/purchase-journeys", scope));
  const [query, setQuery] = useState("");
  const campaigns = response.data?.campaigns ?? [];
  const site = response.data?.site ?? [];
  const available = [...site, ...campaigns];
  const selected = available.find(({ id }) => id === filters.get("purchaseDataset")) ?? available[0];
  const campaignMatches = campaigns.filter((entry) => datasetLabel(entry).toLocaleLowerCase("da-DK").includes(query.trim().toLocaleLowerCase("da-DK")));
  const hasGap = selected && (selected.recordedDays !== selected.days || selected.sessions.subtotal !== null);
  return <>
    <PageHeader title="Købsrejser" description="Se, hvilke links der skaber trafik og registrerede webkøb. Undersøg checkout, når sporing viser, hvor ofte den bliver startet."
      action={<Link className="button" href={href("/campaigns")}>Se kampagner<ArrowUpRight size={15} aria-hidden /></Link>} />
    {response.loading && !response.data ? <Loading /> : response.error ? <Fault error={response.error} retry={response.reload} /> : <div className="content-stack">
      <div id="kobsforlob">
        <Card title="Fra besøg til køb" subtitle={dateText(scope.from) + " – " + dateText(scope.to)}>
          {selected ? <div className="content-stack">
            <label className={`field ${styles.dataset}`}><span>Datagrundlag</span>
              <select value={selected.id} onChange={(event) => router.replace(href("/journeys", { purchaseDataset: event.target.value }), { scroll: false })}>
                {site.length > 0 && <optgroup label="Websitets dagstal">{site.map((entry) => <option key={entry.id} value={entry.id}>{datasetLabel(entry)}</option>)}</optgroup>}
                {campaigns.length > 0 && <optgroup label="UTM-kampagner">{campaigns.map((entry) => <option key={entry.id} value={entry.id}>{datasetLabel(entry)}</option>)}</optgroup>}
              </select>
            </label>
            <JourneyStages dataset={selected} />
            <Definition values={[
              ...(selected.purchaseSessions.coveredDays > 0 ? [{ label: "Registrerede køb", value: <DataCell measure={selected.purchases} /> }] : []),
              { label: "Registreret købsværdi på websitet", value: <>{display(selected.webRevenue, selected.currency)}{selected.webRevenue.subtotal !== null && <small className="muted"> delsum</small>}</> },
            ]} />
            {selected.checkoutShare !== null || selected.purchaseShare !== null
              ? <p className="muted">Andelene bruger sessioner fra samme datagrundlag og periode. En session kan have både checkout og køb.</p>
              : <p className="muted">En andel kræver, at kilden oplyser både det samlede antal sessioner og antallet af sessioner med den valgte hændelse.</p>}
            {hasGap && <p className="notice attention" role="status">Nogle dage eller målinger mangler. Værdier mærket delsum viser det, kilden har registreret.</p>}
            <details className="disclosure"><summary>Måling og dækning</summary>
              <Definition values={[
                { label: "Kilde", value: sourceName(selected.source) }, { label: "Property / konto", value: selected.accountId },
                { label: "Kildens tidszone", value: selected.sourceTimezone === "unknown" ? "Ukendt" : selected.sourceTimezone },
                { label: "Målte dage", value: `${selected.recordedDays} af ${selected.days}` },
                { label: "Kildeudtræk", value: count(selected.snapshots) },
                ...(selected.utm ? [{ label: "UTM-kilde og medium", value: selected.utm.source + " / " + selected.utm.medium }] : []),
                ...(selected.duplicateDays > 0 ? [{ label: "Dage med overlappende rækker", value: count(selected.duplicateDays) }] : []),
              ]} />
              <p className="muted">Websitets dagstal og UTM-opdelinger vises hver for sig, så de samme sessioner kun tæller én gang i en visning.</p>
            </details>
          </div> : <Empty title="Ingen webmålinger i dette udvalg" action={<Link className="button small" href={href("/connections")}>Se datakilder</Link>}>
            {scope.channel || scope.product || scope.market
              ? "Prøv en anden periode eller opdeling. Visning efter kanal, produkt eller marked kræver, at opdelingen findes i kildedata."
              : "Tilslut GA4 eller importér en webmåling med sessioner og registrerede køb i perioden."}
          </Empty>}
        </Card>
      </div>
      <Card title="Køb fra UTM-links" subtitle="Følg eksempelvis Google, Meta, TV 2 Play og QR-koder på de UTM-værdier, linket sender til websitet.">
        {campaigns.length ? <div className="content-stack">
          <label className={`field ${styles.dataset}`}><span>Søg i UTM-links</span>
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Kampagne, kilde eller medium" />
          </label>
          {campaignMatches.length ? <div className="table-scroll" role="region" tabIndex={0} aria-label="Målinger pr. UTM-link"><table>
            <caption className="visually-hidden">Målinger pr. UTM-link</caption>
            <thead><tr><th scope="col">UTM-kampagne</th><th scope="col">Sessioner</th><th scope="col">Køb</th><th scope="col">Andel sessioner med køb</th></tr></thead>
            <tbody>{campaignMatches.map((entry) => <tr key={entry.id}>
              <th scope="row"><Link className="text-button" href={href("/journeys", { purchaseDataset: entry.id }) + "#kobsforlob"}>{entry.utm?.campaign}</Link>
                <small className={styles.campaignCaption}>{entry.utm?.source} / {entry.utm?.medium}{dimensions(entry) && " · " + dimensions(entry)} · {entry.accountId}</small></th>
              <td><DataCell measure={entry.sessions} /></td><td><DataCell measure={entry.purchases} /></td><td>{pct(entry.purchaseShare)}</td>
            </tr>)}</tbody>
          </table></div> : <p className="muted">Ingen UTM-links matcher din søgning.</p>}
        </div> : <Empty title="Der er ingen UTM-målinger i perioden" action={<Link className="button small" href={href("/connections")}>Data og forbindelser</Link>}>
          Brug et link med UTM-kilde, medium og kampagne. Importér linkets webmålinger for at se tallene her.
        </Empty>}
      </Card>
    </div>}
  </>;
}
