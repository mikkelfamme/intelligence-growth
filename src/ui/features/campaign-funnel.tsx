"use client";

import Link from "next/link";
import { ArrowDown, ArrowUpRight, Plus } from "lucide-react";
import { Fragment } from "react";
import { count, money, scoped, title, useLoad } from "../api";
import { Card, Empty, Fault, Loading, PageHeader } from "../primitives";
import { useWorkspace } from "../workspace";
import { campaignExtraParams, campaignFilters, campaignItems, funnelSteps, type CampaignItem, type CampaignMetrics, type CampaignPortfolio } from "./campaign-data";
import { CampaignFilterBar } from "./campaigns";

type Stage = CampaignMetrics & { role: string; name?: string; campaignIds: string[] };
type FunnelView = CampaignPortfolio & { stages: Stage[]; scope?: { currency?: string } };

const stageMetrics: { field: keyof CampaignMetrics; label: string; amount?: boolean }[] = [
  { field: "impressions", label: "Eksponeringer" }, { field: "clicks", label: "Annonceklik" },
  { field: "sessions", label: "GA4-sessioner" }, { field: "purchases", label: "GA4-køb" },
  { field: "webRevenue", label: "Observeret GA4-omsætning", amount: true },
  { field: "conversions", label: "Tilskrevne konverteringer" }, { field: "conversionValue", label: "Tilskrevet annonceværdi", amount: true },
];
const metricOrder: Record<string, (keyof CampaignMetrics)[]> = {
  awareness: ["impressions", "sessions"], consideration: ["clicks", "sessions", "impressions"],
  conversion: ["conversions", "conversionValue", "purchases", "webRevenue", "sessions"],
  retention: ["conversions", "conversionValue", "purchases", "webRevenue", "clicks", "sessions"],
  unknown: ["clicks", "sessions", "conversions", "purchases"],
};

export function Funnel() {
  const { href, scope, filters } = useWorkspace();
  const extras = campaignExtraParams(filters);
  const response = useLoad<FunnelView>(scoped("/campaigns/funnel", scope, campaignFilters(filters, "active")));
  const items = campaignItems(response.data);
  const stages = response.data?.stages ?? [];
  const currency = response.data?.scope?.currency ?? "DKK";
  const steps = funnelSteps.map((step) => {
    const stage = stages.find(({ role }) => role === step.value);
    const atStage = items.filter((item) => item.primary === step.value || stage?.campaignIds.includes(item.id));
    return { ...step, stage, atStage, name: stage?.name || step.label };
  });
  const unclassified = items.filter(({ primary }) => !primary);
  const unknown = stages.find(({ role }) => role === "unknown");

  return <div className="content-stack campaign-page">
    <PageHeader title="Funnel" description="Se hvor kampagnerne møder gæsten, hvad de bruger, og hvilke resultater der er målt ved hvert trin."
      action={<div className="button-row"><Link className="button" href={href("/campaigns", extras)}>Åbn Kampagner</Link>
        <Link className="button primary" href={href("/campaigns", { ...extras, new: "1" })}><Plus size={16} aria-hidden />Opret kampagne</Link></div>} />
    <Card className="campaign-filter-card"><CampaignFilterBar facets={response.data?.filters} path="/funnel" showFollowing={false} /></Card>
    {response.error ? <Fault error={response.error} retry={response.reload} /> : response.loading && !response.data ? <Loading /> :
      <Card title="Kunderejsen" subtitle="En kampagne kan stå ved flere trin, når forbruget er delt." className="campaign-funnel-card">
        <div className="campaign-funnel-stages">
          {steps.map((step) => <Fragment key={step.value}>
            {step.value === "retention" && <div className="campaign-funnel-stage campaign-after-purchase" id="funnel-after-purchase" data-funnel-role="after-purchase">
              <div className="campaign-funnel-phase"><h3>Efter køb</h3></div>
              <div className="campaign-stage-content">
                <p><ArrowDown size={16} aria-hidden /> Gæsten har gennemført købet.</p>
                <Link className="text-button" href={href("/journeys")}>Se Købsrejser <ArrowUpRight size={14} aria-hidden /></Link>
              </div>
            </div>}
            <FunnelStage stage={step.stage} role={step.value} name={step.name} guest={step.guest} task={step.task} items={step.atStage} currency={currency} />
          </Fragment>)}
        </div>
      </Card>}
    {unclassified.length > 0 && <Card title="Kampagner uden valgt formål" subtitle="Åbn en kampagne og vælg dens rolle på kunderejsen.">
      <FunnelStage stage={unknown} role="unknown" name="Uden formål" items={unclassified} currency={currency} />
    </Card>}
  </div>;
}

function FunnelStage({ stage, role, name, guest, task, items, currency }: {
  stage?: Stage; role: string; name: string; guest?: string; task?: string; items: CampaignItem[]; currency: string;
}) {
  const { href, filters } = useWorkspace();
  const stageMeasures = (metricOrder[role] ?? []).flatMap((field) => {
    const metric = stageMetrics.find((candidate) => candidate.field === field);
    const value = stage?.[field];
    return metric && value != null ? [{ label: metric.label, value: metric.amount ? money(value, currency) : count(value, 2) }] : [];
  });
  const classification = role === "unknown" ? null : role;
  return <section className="campaign-funnel-stage" data-funnel-role={role} id={`funnel-${role}`} aria-label={name}>
    {role !== "unknown" && <header className="campaign-funnel-phase">
      <h3>{name}</h3><span>{items.length} {items.length === 1 ? "kampagne" : "kampagner"}</span>
    </header>}
    <div className="campaign-stage-content">
      {items.length > 0 && <ul className="campaign-stage-links" aria-label={`${name} · kampagner`}>
        {items.map((entry) => <li key={entry.id}><Link href={href("/campaigns", { ...campaignExtraParams(filters), id: entry.id })}>
          <span><strong>{title(entry)}</strong><small>{entry.channelLabel}{entry.accountLabel ? ` · ${entry.accountLabel}` : ""}
            {entry.tracking === "utm" ? " · UTM / QR" : ""}{entry.funding === "grant_credit" ? " · Annoncekredit" : ""}{entry.primary !== classification ? " · Delt forbrug" : ""}</small></span>
          <ArrowUpRight size={15} aria-hidden />
        </Link></li>)}
      </ul>}
      <div className="campaign-stage-performance">
        <div className="campaign-stage-spend"><span>Kontant annonceforbrug</span><strong>{money(stage?.spend, currency)}</strong>
          {stage?.coverage === "partial" && <small>Observeret delsum</small>}
          {stage?.spend == null && (items.length ? <small>{items.every(({ tracking }) => tracking === "utm") ? "Kun trafikmåling" : "Intet sikkert forbrugstal"}</small> : null)}
        </div>
        {stageMeasures.length ? <dl className="campaign-stage-metrics">{stageMeasures.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl> :
          <p className="muted campaign-stage-missing">{items.length ? "Resultattal mangler for perioden." : "Ingen kampagner på trinnet med de valgte filtre."}</p>}
      </div>
      {guest && <div className="campaign-stage-context"><p>{guest}</p><p>{task}</p></div>}
    </div>
    {!stage && !items.length && role === "unknown" && <Empty title="Alle viste kampagner har et formål" />}
  </section>;
}
