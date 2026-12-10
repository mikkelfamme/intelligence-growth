"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, CircleCheck, Filter, Plus, Save, Search, Star } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useForm } from "react-hook-form";
import type { ColumnDef } from "@tanstack/react-table";
import { campaignIdeaBrief } from "../../domain/campaign-ideas";
import { count, dateText, money, request, rows, scoped, string, title, useLoad, type Collection, type Data, type Entry } from "../api";
import { Card, DataTable, Definition, Drawer, Empty, Fault, Loading, PageHeader, Status } from "../primitives";
import { coerceValues, editableValues, RecordFields, RecordHistory, useCustomRecordFields } from "../records";
import { useUnsaved, useWorkspace } from "../workspace";
import {
  campaignChannels, campaignColumns, campaignExtraParams, campaignFilters, campaignItems, campaignRoleLabel, campaignStatuses,
  campaignViewId, campaignViewKind, countries, defaultCampaignColumns, funnelSteps, mergeChoices, optionLabel, products, templateDefaults, templates, withCurrent,
  type CampaignColumnId, type CampaignFacets, type CampaignItem, type CampaignMetrics, type CampaignPortfolio,
} from "./campaign-data";
import { campaignDraft, campaignPayload, CampaignFields, CampaignSelect } from "./campaign-fields";
import { CampaignIdeas } from "./campaign-ideas";
import { useViewColumns } from "./view-column-settings";

function CampaignState({ value }: { value: string }) {
  return <Status value={value === "active" ? "complete" : value} label={value === "unknown" ? "Uafklaret" : optionLabel(value, campaignStatuses, "Ukendt status")} />;
}

const statusBasis: Record<string, string> = { recent_activity: "Registreret aktivitet de seneste syv afsluttede dage", manual: "Valgt i appen", dates: "Udledt af kampagnedatoer", unknown: "Afventer aktivitet eller valg" };
const attributionDateBasis: Record<string, string> = {
  source_segments_date: "Googles rapportdato", source_DateStart: "Metas rapportdato", interaction: "Dato for annonceinteraktion",
  impression: "Dato for annoncevisning", microsoft_ads_report_utc_day: "Bings rapportdato i UTC",
  ad_event_time: "Dato for annoncehændelsen", conversion_date: "Dato for konverteringen",
};

export function CampaignFilterBar({ facets, path, defaultStatus = "active", showFollowing = true }: {
  facets?: CampaignFacets; path: "/campaigns" | "/funnel"; defaultStatus?: string; showFollowing?: boolean;
}) {
  const { filters, href, scope } = useWorkspace();
  const router = useRouter();
  const current = { ...campaignExtraParams(filters), status: filters.get("status") || defaultStatus };
  const activeAdvanced = Boolean(filters.get("region") || filters.get("tracking") || filters.get("stage") || scope.market || scope.product);
  const set = (changes: Record<string, string | undefined>) => router.replace(href(path, { ...current, ...changes }), { scroll: false });
  const accounts = withCurrent(facets?.accounts ?? [], filters.get("accountId") ?? "");
  const availableChannels = mergeChoices(campaignChannels, facets?.channels);
  const q = filters.get("q") ?? "";
  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = string(new FormData(event.currentTarget).get("q")).trim();
    set({ q: value || undefined });
  }
  const selectedChannels = !scope.channel && !filters.get("accountId");
  const googleAccount = accounts.find(({ value }) => value === "b2c") ?? accounts.find(({ label }) => /\bb2c\b/i.test(label));
  const following = filters.get("following") === "true";
  return <div className="campaign-filters" role="group" aria-label="Kampagnefiltre">
    {path === "/funnel" && <div className="tabs campaign-quick-filters" aria-label="Vis kampagner for">
      <button type="button" aria-pressed={selectedChannels} onClick={() => set({ channel: undefined, accountId: undefined })}>Alle kanaler</button>
      {googleAccount && <button type="button" aria-pressed={scope.channel === "google" && filters.get("accountId") === googleAccount.value}
        onClick={() => set({ channel: "google", accountId: googleAccount.value })}>Google B2C</button>}
      <button type="button" aria-pressed={scope.channel === "meta" && !filters.get("accountId")} onClick={() => set({ channel: "meta", accountId: undefined })}>Meta</button>
    </div>}
    <div className="campaign-filter-grid">
      <form key={q} className="campaign-search field" onSubmit={search}>
        <label htmlFor="campaign-search">Søg kampagner</label>
        <div className="campaign-search-input"><input id="campaign-search" name="q" type="search" placeholder="Navn, UTM-værdi eller id" defaultValue={q} maxLength={180} />
          <button className="button" type="submit" aria-label="Søg"><Search size={16} aria-hidden /></button></div>
      </form>
      <CampaignSelect label="Kanal" value={scope.channel} choices={withCurrent(availableChannels, scope.channel)} empty="Alle kanaler"
        onChange={(channel) => set({ channel: channel || undefined, accountId: undefined })} />
      <CampaignSelect label="Google Ads-konto" value={filters.get("accountId") ?? ""} choices={accounts} empty="Alle konti"
        onChange={(accountId) => set({ accountId: accountId || undefined, ...(accountId ? { channel: "google" } : {}) })} />
      <CampaignSelect label="Status" value={current.status} choices={[{ value: "all", label: "Alle statusser" }, ...campaignStatuses]} onChange={(status) => set({ status })} />
    </div>
    <div className="campaign-filter-footer">
      {showFollowing && <label className="field-checkbox campaign-follow-filter"><input key={String(following)} type="checkbox" defaultChecked={following}
        onChange={(event) => set({ following: event.target.checked ? "true" : undefined })} />Kun kampagner jeg følger</label>}
      <button className="text-button" type="button" onClick={() => set({
        q: undefined, accountId: undefined, channel: undefined, status: undefined, following: undefined,
        stage: undefined, product: undefined, market: undefined, region: undefined, tracking: undefined,
      })}>Nulstil kampagnefiltre</button>
    </div>
    <details className="disclosure" open={activeAdvanced ? true : undefined}>
      <summary><Filter size={14} aria-hidden /> Flere filtre</summary>
      <div className="campaign-filter-grid campaign-advanced-grid">
        <CampaignSelect label="Produkt" value={scope.product} choices={withCurrent(mergeChoices(facets?.products, products), scope.product)} empty="Alle produkter"
          onChange={(product) => set({ product: product || undefined })} />
        <CampaignSelect label="Marked (land)" value={scope.market} choices={withCurrent(mergeChoices(facets?.markets, countries), scope.market)} empty="Alle lande"
          onChange={(market) => set({ market: market || undefined, region: undefined })} />
        <CampaignSelect label="Område" value={filters.get("region") ?? ""} choices={withCurrent(facets?.regions ?? [], filters.get("region") ?? "")} empty="Alle områder"
          onChange={(region) => set({ region: region || undefined })} />
        <CampaignSelect label="Måling" value={filters.get("tracking") ?? ""} choices={[{ value: "ads", label: "Digital annoncekampagne" }, { value: "utm", label: "UTM / QR" }]}
          empty="Alle typer" onChange={(tracking) => set({ tracking: tracking || undefined })} />
        <CampaignSelect label="Formål" value={filters.get("stage") ?? ""} choices={[...funnelSteps, { value: "unknown", label: "Intet formål valgt" }]}
          empty="Alle formål" onChange={(stage) => set({ stage: stage || undefined })} />
      </div>
    </details>
  </div>;
}

function CampaignResult({ campaign }: { campaign: CampaignItem }) {
  const values = campaign.metrics;
  if (campaign.tracking === "utm") {
    if (values.purchases != null) return <div className="campaign-result"><strong>{count(values.purchases, 2)} GA4-køb</strong>
      {values.sessions != null && <small>{count(values.sessions)} GA4-sessioner</small>}</div>;
    if (values.sessions != null) return <div className="campaign-result"><strong>{count(values.sessions)} GA4-sessioner</strong></div>;
    return <span className="muted">Mangler GA4-data</span>;
  }
  if (values.conversions != null) return <div className="campaign-result"><strong>{count(values.conversions, 2)} tilskrevne konverteringer</strong>
    {values.conversionValue != null && <small>{money(values.conversionValue, values.currency)} tilskrevet værdi</small>}</div>;
  if (values.conversionValue != null) return <div className="campaign-result"><strong>{money(values.conversionValue, values.currency)} tilskrevet værdi</strong></div>;
  if (values.clicks != null) return <div className="campaign-result"><strong>{count(values.clicks)} annonceklik</strong></div>;
  if (values.impressions != null) return <div className="campaign-result"><strong>{count(values.impressions)} eksponeringer</strong></div>;
  return <span className="muted">Mangler målinger</span>;
}

function CampaignSpend({ campaign }: { campaign: CampaignItem }) {
  if (campaign.tracking === "utm") return <span className="muted">Kun trafikmåling</span>;
  return <span className="campaign-result"><strong>{money(campaign.metrics.spend, campaign.metrics.currency)}</strong>
    {campaign.funding === "grant_credit" && <small>Annoncekredit · Google Grants</small>}
    {campaign.metrics.spend != null && campaign.metrics.coverage === "partial" && <small>Delvis dækning</small>}</span>;
}

function CampaignRoas({ campaign }: { campaign: CampaignItem }) {
  const { attributedRoas, attributionDefinition, coverage } = campaign.metrics;
  if (attributedRoas == null || !attributionDefinition) {
    const reason = campaign.tracking === "utm" ? "Ingen platformsmåling for UTM" : "Mangler sammenlignelige tal til ROAS";
    return <span className="muted" title={reason}><span aria-hidden>—</span><span className="visually-hidden">{reason}</span></span>;
  }
  const { action, window, dateBasis } = attributionDefinition;
  return <span className="campaign-result" title={`${campaign.sourceLabel} · ${action} · ${window} · ${attributionDateBasis[dateBasis] ?? dateBasis}`}>
    <strong>{count(attributedRoas, 2)}×</strong>
    <small>{campaign.sourceLabel}{campaign.funding === "grant_credit" ? " · annoncekredit" : ""}</small>
    {/^(ukendt|unknown)$/i.test(window) && <small>Ukendt tilskrivningsvindue</small>}
    {window === "unified_ad_set_window" && <small>Tilskrivning efter annoncesæt</small>}
    {coverage === "partial" && <small>Kun målte dage</small>}
  </span>;
}

export function Campaigns() {
  const { href, scope, filters } = useWorkspace();
  const router = useRouter();
  const selection = campaignFilters(filters, "active");
  const list = useLoad<CampaignPortfolio>(scoped("/campaigns/portfolio", scope, selection));
  const settingResponse = useLoad<Collection>("/settings");
  const settings = rows(settingResponse.data);
  const columnIds = useViewColumns(campaignViewKind, campaignColumns, defaultCampaignColumns);
  const items = campaignItems(list.data);
  const intentId = filters.get("id");
  const creating = filters.get("new") === "1";
  const opportunity = filters.get("opportunity");
  const detail = useLoad<Entry>(intentId && !creating ? "/campaigns/" + encodeURIComponent(intentId) : null);
  const [lastSaved, setLastSaved] = useState<Entry>();
  const [followPending, setFollowPending] = useState<string>();
  const [followFeedback, setFollowFeedback] = useState("");
  const [followError, setFollowError] = useState<Error>();
  const opener = useRef<HTMLElement | null>(null);
  const extras = campaignExtraParams(filters);
  const current = lastSaved?.id === intentId && lastSaved.version >= (detail.data?.version ?? 0) ? lastSaved : detail.data;
  const selected = items.find(({ id }) => id === intentId);
  const opportunities = list.data?.opportunities ?? [];
  const savedIdeas = list.data?.savedIdeas ?? [];
  const idea = savedIdeas.find(({ data }) => data.idea.id === opportunity)?.data.idea ?? opportunities.find(({ id }) => id === opportunity);
  const initialDraft = idea ? { ...idea.template, ideaBrief: campaignIdeaBrief(idea) } : undefined;

  function open(options: Record<string, string>, origin: HTMLElement) {
    opener.current = origin;
    router.push(href("/campaigns", { ...extras, ...options }), { scroll: false });
  }
  function close() {
    if (document.querySelector('.dialog [data-unsaved="true"]') && !window.confirm("Der er ugemte ændringer. Luk alligevel?")) return;
    router.replace(href("/campaigns", extras), { scroll: false });
  }
  function saved(entry: Entry) {
    setLastSaved(entry);
    list.reload();
    detail.reload();
    if (creating || intentId !== entry.id) router.replace(href("/campaigns", { ...extras, id: entry.id }), { scroll: false });
  }
  async function follow(entry: CampaignItem) {
    setFollowFeedback("");
    setFollowError(undefined);
    setFollowPending(entry.id);
    try {
      const { data } = await request<Entry>("/campaigns/" + entry.id, { method: "PATCH", body: { version: entry.version, data: { following: !entry.following } } });
      setFollowFeedback(data.data.following ? "Kampagnen følges på Mit overblik." : "Kampagnen er fjernet fra Mit overblik.");
      if (intentId === entry.id) setLastSaved(data);
      list.reload();
      detail.reload();
    } catch (error) {
      setFollowError(error instanceof Error ? error : new Error("Kampagnen kunne ikke opdateres."));
      list.reload();
    } finally { setFollowPending(undefined); }
  }
  function followButton(entry: CampaignItem) {
    return <button type="button" className="icon-button campaign-follow" aria-pressed={entry.following}
      aria-label={entry.following ? `Stop med at følge ${title(entry)}` : `Følg ${title(entry)}`} disabled={Boolean(followPending) || list.loading}
      onClick={() => void follow(entry)}><Star size={17} fill={entry.following ? "currentColor" : "none"} aria-hidden /></button>;
  }

  function campaignName(item: CampaignItem) {
    return <div className="campaign-row-name"><Link className="text-button" href={href("/campaigns", { ...extras, id: item.id })}>{title(item)}</Link>
        <small>{item.channelLabel}{item.accountLabel ? ` · ${item.accountLabel}` : ""}{item.tracking === "utm" ? " · UTM / QR" : ""}</small></div>;
  }
  const markets = mergeChoices(list.data?.filters?.markets, countries);
  const columnCells: Record<CampaignColumnId, { accessor?: (item: CampaignItem) => unknown; render: (item: CampaignItem) => ReactNode }> = {
    results: { render: (item) => <CampaignResult campaign={item} /> },
    roas: { accessor: ({ metrics }) => metrics.attributedRoas == null ? null : Number(metrics.attributedRoas), render: (item) => <CampaignRoas campaign={item} /> },
    purchases: { accessor: ({ metrics }) => metrics.purchases == null ? null : Number(metrics.purchases), render: ({ metrics }) => count(metrics.purchases, 2) },
    webRevenue: { accessor: ({ metrics }) => metrics.webRevenue == null ? null : Number(metrics.webRevenue), render: ({ metrics }) => money(metrics.webRevenue, metrics.webCurrency) },
    clicks: { accessor: ({ metrics }) => metrics.clicks == null ? null : Number(metrics.clicks), render: ({ metrics }) => count(metrics.clicks) },
    impressions: { accessor: ({ metrics }) => metrics.impressions == null ? null : Number(metrics.impressions), render: ({ metrics }) => count(metrics.impressions) },
    spend: { accessor: ({ metrics }) => metrics.spend == null ? null : Number(metrics.spend), render: (item) => <CampaignSpend campaign={item} /> },
    status: { accessor: ({ status }) => status, render: (item) => <span className="campaign-result"><CampaignState value={item.status} />
      {item.statusBasis === "recent_activity" && <small>Registreret aktivitet</small>}</span> },
    purpose: { accessor: ({ primary }) => campaignRoleLabel(primary), render: ({ primary }) => campaignRoleLabel(primary) },
    location: { accessor: ({ data }) => optionLabel(data.market, markets), render: ({ data }) =>
      <span className="campaign-result">{optionLabel(data.market, markets)}{data.region ? <small>{string(data.region)}</small> : null}</span> },
    follow: { render: followButton },
  };
  const visible = columnIds.flatMap((id) => campaignColumns.filter((column) => column.id === id));
  const columns: ColumnDef<CampaignItem, unknown>[] = [
    { id: "name", accessorFn: title, header: "Kampagne", enableHiding: false, cell: ({ row }) => campaignName(row.original) },
    ...visible.map(({ id, label }) => ({ id, header: label, accessorFn: columnCells[id].accessor, cell: ({ row }: { row: { original: CampaignItem } }) => columnCells[id].render(row.original) })),
  ];
  return <div className="content-stack campaign-page">
    <PageHeader title="Kampagner" description="Find aktive digitale kampagner og følg resultater fra eksterne UTM-links og QR-koder."
      action={<div className="button-row campaign-idea-buttons"><Link className="button" href="#kampagneideer">Se kampagneidéer</Link>
        <button className="button primary" data-create-trigger onClick={(event) => open({ new: "1" }, event.currentTarget)}><Plus size={16} aria-hidden />Opret kampagne</button></div>} />
    <Card className="campaign-filter-card"><CampaignFilterBar facets={list.data?.filters} path="/campaigns" /></Card>
    <Card title={filters.get("status") && filters.get("status") !== "active" ? "Kampagneoversigt" : "Aktive kampagner"}
      subtitle={list.data ? `${items.length} ${items.length === 1 ? "kampagne" : "kampagner"}` : undefined}
      action={<div className="button-row campaign-idea-buttons">
        <Link className="text-button" href={`${href("/settings")}#${campaignViewId}`}>Tilpas kolonner</Link>
        <Link className="text-button" href={href("/funnel", extras)}>Se i Funnel <ArrowUpRight size={15} aria-hidden /></Link></div>}>
      {followFeedback && <p className="campaign-feedback" role="status"><CircleCheck size={15} aria-hidden />{followFeedback}</p>}
      {followError && <Fault error={followError} />}
      {list.error ? <Fault error={list.error} retry={list.reload} /> : list.loading && !list.data ? <Loading /> : items.length ? <>
        <div className="campaign-data-table"><DataTable data={items} columns={columns} caption="Kampagner" customizable={false} /></div>
        <ul className="campaign-mobile-list" aria-label="Kampagner">{items.map((entry) => <li key={entry.id}>
          {campaignName(entry)}
          {visible.length > 0 && <dl className="campaign-mobile-values">{visible.map(({ id, label }) => <div key={id}>
            <dt>{label}</dt><dd>{columnCells[id].render(entry)}</dd></div>)}</dl>}
        </li>)}</ul>
      </> : <Empty title="Ingen kampagner matcher filtrene" action={<button className="button small" onClick={(event) => open({ new: "1" }, event.currentTarget)}>Opret kampagne</button>}>
        Se andre statusser eller nulstil dine kampagnefiltre.</Empty>}
    </Card>
    <div id="kampagneideer"><CampaignIdeas opportunities={opportunities} saved={savedIdeas} selection={{ ...scope, ...selection }} loading={list.loading}
      reload={list.reload} onDraft={(id, origin) => open({ new: "1", opportunity: id }, origin)} /></div>
    <Drawer open={creating || Boolean(intentId)} onOpenChange={(show) => { if (!show) close(); }} title={creating ? "Opret kampagne" : current ? title(current) : "Kampagne"}
      description={creating ? "Registrer kampagnen og vælg, hvor du vil følge dens resultater." : current ? `Version ${current.version} · Opdateret ${dateText(current.updatedAt)}` : undefined}
      focusTarget={() => opener.current?.isConnected ? opener.current : document.querySelector<HTMLElement>("[data-create-trigger]")}>
      {creating ? opportunity && list.loading && !list.data ? <Loading /> : <CampaignEditor key={opportunity ?? "new"}
        initial={initialDraft ? { ...initialDraft, status: "planned" } : undefined} settings={settings} onSaved={saved} /> :
        current ? <div className="content-stack">
          {lastSaved?.id === current.id && <p className="notice success" role="status"><CircleCheck size={16} aria-hidden />Kampagnen er gemt.</p>}
          {current.archivedAt ? <Status value="archived" /> : <>
            <CampaignDetail entry={current} campaign={selected} />
            <details className="disclosure"><summary>Redigér kampagne</summary><CampaignEditor key={current.id + ":" + current.version} entry={current} settings={settings} onSaved={saved} /></details>
          </>}
          <RecordHistory route="/campaigns" entry={current} onChange={saved} />
        </div> : detail.error ? <Fault error={detail.error} retry={detail.reload} /> : <Loading />}
    </Drawer>
  </div>;
}

function CampaignDetail({ entry, campaign }: { entry: Entry; campaign?: CampaignItem }) {
  const { href } = useWorkspace();
  const values: CampaignMetrics = campaign?.metrics ?? {};
  const utm = entry.data.tracking === "utm" || campaign?.tracking === "utm";
  const measures = utm ? [
    { label: "GA4-sessioner", value: count(values.sessions) }, { label: "GA4-køb", value: count(values.purchases, 2) },
    { label: "Observeret omsætning i GA4", value: money(values.webRevenue, values.webCurrency) },
  ] : [
    { label: campaign?.funding === "grant_credit" ? "Brugt annoncekredit" : "Annonceforbrug", value: money(values.spend, values.currency) },
    { label: "Eksponeringer", value: count(values.impressions) }, { label: "Annonceklik", value: count(values.clicks) },
    { label: "Platformens tilskrevne konverteringer", value: count(values.conversions, 2) },
    { label: "Platformens tilskrevne værdi", value: money(values.conversionValue, values.currency) },
    ...(campaign ? [{ label: "Tilskrevet ROAS", value: <CampaignRoas campaign={campaign} /> }] : []),
  ];
  return <div className="content-stack">
    {campaign?.measurementConflict && <p className="notice attention" role="status">Flere kilder eller konti matcher kampagnens id. Kontrollér kilde, konto og id i kampagnens indstillinger.</p>}
    <Definition values={[
      { label: "Kilde", value: campaign?.sourceLabel ?? string(entry.data.source, "Manuel") },
      { label: "Primært formål", value: campaignRoleLabel(entry.data.primary) },
      ...(campaign ? [{ label: "Status", value: <span className="campaign-result"><CampaignState value={campaign.status} />{campaign.statusBasis && <small>{statusBasis[campaign.statusBasis]}</small>}</span> }] : []),
      ...measures,
    ]} />
    {values.coverage && !["complete", "ok"].includes(values.coverage) && <div><Status value={values.coverage} /></div>}
    {values.attributionDefinition && <Definition values={[
      { label: "Konverteringshandling i kilden", value: values.attributionDefinition.action },
      { label: "Tilskrivningsvindue", value: values.attributionDefinition.window },
      { label: "Datogrundlag for tilskrivningen", value: attributionDateBasis[values.attributionDefinition.dateBasis] ?? values.attributionDefinition.dateBasis },
    ]} />}
    {Boolean(entry.data.ideaBrief) && <section className="campaign-brief-detail"><h3>Idé til kampagnen</h3><p>{string(entry.data.ideaBrief)}</p></section>}
    {utm && <div className="campaign-utm-detail"><Definition values={[
      { label: "utm_source", value: string(entry.data.utmSource) }, { label: "utm_medium", value: string(entry.data.utmMedium) },
      { label: "utm_campaign", value: string(entry.data.utmCampaign) },
    ]} /><Link className="text-button" href={href("/connections", { import: "ga4_utm" })}>Opsæt eller importér GA4 UTM-data <ArrowUpRight size={14} aria-hidden /></Link></div>}
    {!utm && <Link className="text-button" href={href("/reports", { template: "campaign", objectId: entry.id })}>Åbn kampagnegennemgang <ArrowUpRight size={14} aria-hidden /></Link>}
  </div>;
}

function CampaignEditor({ entry, initial, settings, onSaved }: { entry?: Entry; initial?: Data; settings: Entry[]; onSaved: (entry: Entry) => void }) {
  const { href } = useWorkspace();
  const briefId = useId();
  const [original] = useState(() => campaignDraft(entry ? { ...entry.data, status: string(entry.data.status) } : initial));
  const [originalBrief] = useState(() => string(entry?.data.ideaBrief ?? initial?.ideaBrief));
  const [brief, setBrief] = useState(originalBrief);
  const [draft, setDraft] = useState(original);
  const [template, setTemplate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error>();
  const mutation = useRef<{ json: string; key: string } | null>(null);
  const customFields = useCustomRecordFields("campaign");
  const defaults = useMemo(() => editableValues(customFields, entry?.data), [customFields, entry]);
  const form = useForm<Data>({ defaultValues: defaults });
  const { reset, formState: { isDirty } } = form;
  useEffect(() => { reset(defaults, { keepDirtyValues: true }); }, [defaults, reset]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(original) || isDirty || brief !== originalBrief;
  useUnsaved(dirty);

  function chooseTemplate(id: string) {
    const selected = templates(settings).find((entry) => entry.id === id);
    setTemplate(id);
    if (selected) setDraft(campaignDraft({ ...templateDefaults(selected, settings), name: draft.name, status: draft.status, following: draft.following }));
  }

  async function submit(values: Data) {
    setBusy(true);
    setError(undefined);
    try {
      const data = { ...campaignPayload(draft, settings), ...coerceValues(customFields, values),
        ...(originalBrief || brief ? { ideaBrief: brief.trim() } : {}) };
      const body = entry ? { version: entry.version, data } : { data };
      const json = JSON.stringify(body);
      if (mutation.current?.json !== json) mutation.current = { json, key: crypto.randomUUID() };
      const result = await request<Entry>(entry ? "/campaigns/" + entry.id : "/campaigns", {
        method: entry ? "PATCH" : "POST", body, key: mutation.current.key,
      });
      onSaved(result.data);
    } catch (caught) { setError(caught instanceof Error ? caught : new Error("Kampagnen kunne ikke gemmes.")); }
    finally { setBusy(false); }
  }

  return <form className="form campaign-editor" data-unsaved={dirty} onSubmit={(event) => void form.handleSubmit(submit)(event)}>
    {!entry && <div className="campaign-template-chooser">
      <CampaignSelect label="Start fra en skabelon" value={template} choices={templates(settings).map((entry) => ({ value: entry.id, label: title(entry) }))}
        empty="Uden skabelon" onChange={chooseTemplate} />
      <Link className="text-button" href={href("/settings", { section: "campaign_templates" })}>Tilpas skabeloner i Indstillinger <ArrowUpRight size={14} aria-hidden /></Link>
    </div>}
    <CampaignFields draft={draft} onChange={setDraft} settings={settings} />
    {Boolean(originalBrief || brief) && <div className="field">
      <label htmlFor={briefId}>Idé til kampagnen</label>
      <textarea id={briefId} value={brief} maxLength={3000} rows={6} onChange={(event) => setBrief(event.target.value)} />
    </div>}
    {customFields.length > 0 && <div className="campaign-field-section"><h3>Egne felter</h3><RecordFields fields={customFields} form={form} /></div>}
    {error && <Fault error={error} />}
    <div className="form-footer"><button type="submit" className="button primary" disabled={busy}><Save size={15} aria-hidden />{busy ? "Gemmer…" : "Gem kampagne"}</button></div>
  </form>;
}
