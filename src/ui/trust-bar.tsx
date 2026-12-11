"use client";

import Link from "next/link";
import { ChevronDown, CircleAlert, CircleCheck, CircleDashed, Clock3 } from "lucide-react";
import { useState } from "react";
import { dataTrust, type DataTrust, type FreshnessState, type SourceFreshness } from "../domain/data-trust";
import { array, dateText, type Entry } from "./api";
import { Drawer } from "./primitives";

const stateLabels: Record<FreshnessState, string> = {
  fresh: "Opdateret", partial: "Delvis dækning", delayed: "Forsinket", stale: "Forældet", error: "Fejl", not_configured: "Ikke sat op",
};
const originLabels: Record<SourceFreshness["origin"], string> = {
  live: "Livedata", demo: "Demodata", fixture: "Testdata", none: "Ingen data",
};
const stateIcons = { fresh: CircleCheck, partial: Clock3, delayed: Clock3, stale: Clock3, error: CircleAlert, not_configured: CircleDashed } as const;

export function useDataTrust(connections: unknown, today: string, mode: string): DataTrust {
  return dataTrust(array<Entry>(connections), { today, mode, ignore: ["klaviyo"] });
}

/** Altid synlig: demo eller live, og hvor friske kilderne er. */
export function TrustBar({ trust, version, localWorkspace, href }: {
  trust: DataTrust; version: string; localWorkspace: boolean; href: (path: string, extra?: Record<string, string | undefined>) => string;
}) {
  const [open, setOpen] = useState(false);
  const Icon = stateIcons[trust.state];
  return <div className="trust-bar">
    {trust.mode === "demo"
      ? <span className="data-mode data-mode-demo" data-testid="demo-indicator" title="Opdigtede tal for den fiktive virksomhed. Ingen rigtige data.">Demonstrationsdata</span>
      : trust.mode === "live" ? <span className="data-mode data-mode-live" data-testid="live-indicator"><span className="live-dot" aria-hidden />Livedata</span>
      : trust.mode === "mixed" ? <span className="data-mode data-mode-mixed" data-testid="mixed-indicator" title="Nogle kilder viser testdata eller importerede tal.">Live og testdata blandet</span>
      : null}
    {localWorkspace && <span className="data-mode data-mode-local" data-testid="local-workspace-indicator">Lokalt arbejdsrum</span>}
    <button type="button" className={`freshness freshness-${trust.state}`} onClick={() => setOpen(true)} aria-haspopup="dialog"
      aria-label={`Datafriskhed: ${trust.summary}. Vis kilder`}>
      <Icon size={14} aria-hidden /><span>{trust.summary}</span><ChevronDown size={13} aria-hidden />
    </button>
    {version && trust.mode !== "live" && <small className="profile-version">Version {version}</small>}
    <Drawer open={open} onOpenChange={setOpen} title="Datafriskhed"
      description="Hvor langt hver kilde rækker, sammenholdt med kildens normale forsinkelse. Dagens tal kan være ufuldstændige.">
      <SourceList trust={trust} href={href} onNavigate={() => setOpen(false)} />
    </Drawer>
  </div>;
}

export function SourceList({ trust, href, onNavigate, compact = false }: { trust: DataTrust; href: (path: string, extra?: Record<string, string | undefined>) => string; onNavigate?: () => void; compact?: boolean }) {
  if (!trust.sources.length) return <p className="muted">Der er ingen datakilder endnu. <Link className="text-button" href={href("/connections")} onClick={onNavigate}>Opret en forbindelse</Link></p>;
  return <div className="content-stack">
    <ul className="source-list">
      {trust.sources.map((source) => {
        const Icon = stateIcons[source.state];
        return <li key={source.id} className={`source-row source-${source.state}`}>
          <Icon size={16} aria-hidden />
          <div>
            <Link className="source-name" href={href("/connections", { id: source.id })} onClick={onNavigate}>{source.label}</Link>
            <small>{source.coveredTo ? `Til og med ${dateText(source.coveredTo)} · ${source.note}` : source.note}</small>
          </div>
          <span className="source-tags">
            <span className={`origin-tag origin-${source.origin}`}>{originLabels[source.origin]}</span>
            <span className="state-tag">{stateLabels[source.state]}</span>
          </span>
        </li>;
      })}
    </ul>
    <p className="muted">Normal forsinkelse: annonceplatforme 1 dag, GA4 2 dage, Search Console 3 dage. Tal efter kildens seneste dato er ikke med i perioden.</p>
    {!compact && <Link className="button" href={href("/connections")} onClick={onNavigate}>Åbn Data og forbindelser</Link>}
  </div>;
}

const setupSteps = [
  { provider: "bigquery", title: "Forbind BigQuery", text: "Historik til og med i går fra marketing-martet." },
  { provider: "ga4", title: "Forbind GA4", text: "Dagens besøg og køb, også i realtid." },
  { provider: "google_ads", title: "Forbind Google Ads", text: "Forbrug og konverteringer pr. kampagne." },
  { provider: "meta", title: "Forbind Meta Ads", text: "Forbrug og resultater fra Meta." },
];

/** Vises på overblikket, indtil mindst én kilde leverer data. */
export function Onboarding({ trust, href }: { trust: DataTrust; href: (path: string, extra?: Record<string, string | undefined>) => string }) {
  if (trust.mode !== "none") return null;
  const configured = new Set(trust.sources.filter((source) => source.state !== "not_configured").map((source) => source.provider));
  return <section className="onboarding" aria-labelledby="onboarding-title">
    <div>
      <h2 id="onboarding-title">Kom i gang med dine egne data</h2>
      <p>Arbejdsrummet viser ingen tal, før en kilde er forbundet. Nøgler gemmes på serveren og vises aldrig i browseren.</p>
    </div>
    <ol className="onboarding-steps">
      {setupSteps.map((step, index) => <li key={step.provider} data-done={configured.has(step.provider)}>
        <span className="onboarding-number" aria-hidden>{index + 1}</span>
        <div><Link className="source-name" href={href("/connections", { provider: step.provider })}>{step.title}</Link><small>{step.text}</small></div>
      </li>)}
    </ol>
  </section>;
}

/** Datakvalitet øverst på Data og forbindelser. */
export function DataQualityCard({ trust, href }: { trust: DataTrust; href: (path: string, extra?: Record<string, string | undefined>) => string }) {
  const counts = trust.sources.reduce<Record<string, number>>((all, source) => ({ ...all, [source.state]: (all[source.state] ?? 0) + 1 }), {});
  return <section className="card data-quality" aria-labelledby="data-quality-title">
    <header className="card-title"><div><h2 id="data-quality-title">Datakvalitet</h2><p>{trust.summary}</p></div>
      <div className="quality-counts">{(["fresh", "partial", "delayed", "stale", "error", "not_configured"] as FreshnessState[]).filter((state) => counts[state]).map((state) =>
        <span key={state} className={`quality-count freshness-${state}`}>{counts[state]} {stateLabels[state].toLowerCase()}</span>)}</div>
    </header>
    <SourceList trust={trust} href={href} compact />
  </section>;
}
