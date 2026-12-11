"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowUpRight, CalendarDays, ChevronDown, ChevronRight, CircleHelp, Command, Filter, Menu, Moon, PanelLeftClose, PanelLeftOpen, Search, Sun, X,
} from "lucide-react";
import { createContext, useContext, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Temporal } from "@js-temporal/polyfill";
import { ApiError, array, dateText, defaultScope, localDate, object, rows, scoped, shiftDate, string, title, useLoad, type Data, type Scope } from "./api";
import { BrandIcon, dataRoutes, moduleTabs, modules, navigation, parentModule } from "./nav";
import { Drawer, Fault } from "./primitives";
import { Onboarding, TrustBar, useDataTrust } from "./trust-bar";
import type { DataTrust } from "../domain/data-trust";
import { Overview } from "./features/overview";
import { Actions, Budgets } from "./features/marketing";
import { Campaigns } from "./features/campaigns";
import { configureCampaignAccounts } from "./features/campaign-data";
import { Funnel } from "./features/campaign-funnel";
import { PurchaseJourneys } from "./features/purchase-journeys";
import { Audiences, Journeys } from "./features/research";
import { Keywords } from "./features/keywords";
import { SeoCalendar } from "./features/seo-calendar";
import { Assistant, Connections, Reports, Settings } from "./features/administration";

type WorkspaceState = {
  module: string;
  scope: Scope;
  href: (path: string, additional?: Record<string, string | undefined>) => string;
  filters: URLSearchParams;
  mode: string;
  workspaceLive: boolean;
  asOf: string;
  refreshStatus: () => void;
  dirty: (dirty: boolean) => void;
  trust: DataTrust;
};
const WorkspaceContext = createContext<WorkspaceState | null>(null);

export function useWorkspace() {
  const context = useContext(WorkspaceContext);
  if (!context) throw new Error("Arbejdsområdet mangler kontekst.");
  return context;
}

export function useUnsaved(dirty: boolean) {
  const workspace = useWorkspace();
  const setDirty = workspace.dirty;
  useEffect(() => {
    setDirty(dirty);
    return () => setDirty(false);
  }, [dirty, setDirty]);
}

const scopeFields = ["from", "to", "compareFrom", "compareTo", "product", "market", "channel", "comparison"] as const;
const scopeLabels: Record<string, string> = {
  from: "Fra", to: "Til", compareFrom: "Sammenligning fra", compareTo: "Sammenligning til",
  product: "Produkt", market: "Marked", channel: "Kanal",
};
const dimensionHelp: Record<string, string> = {
  overview: "Perioden og de valgte dimensioner anvendes, hvor kilden har den nødvendige opdeling.",
  budget: "Periode og dimensioner bruges, når forbrug og budget kan sammenholdes i samme scope.",
  campaigns: "Perioden styrer de viste målinger. Kampagnens status beskriver, om den kører nu.",
  funnel: "Forbrug filtreres efter kildegrænser og dokumenteret kampagneklassifikation.",
  reports: "Rapporten låser periode og dimensioner på genereringstidspunktet.",
  assistant: "Spørgsmålet bruger evidens for det valgte scope.",
  audiences: "Segmentets regler og opgørelsestid bestemmer de inkluderede profiler.",
  seo: "Kalenderen viser tjek og analyser på deres planlagte dato.",
  keywords: "Perioden afgrænser de tal, du ser fra Search Console.",
  journeys: "Målingerne følger de sessioner og køb, der er registreret for perioden.",
  actions: "Handlingernes egen frist og evidens bestemmer deres scope.",
  connections: "Periode bruges ved manuel synkronisering.",
  settings: "Indstillingerne gælder for hele arbejdsområdet.",
};

function datePresets(today: string, recordedThrough = "") {
  const to=recordedThrough || shiftDate(today,-1);
  const nextDay=shiftDate(to,1);
  const suffix=recordedThrough ? " i udtrækket" : "";
  return [
    {name:"Seneste 7 dage"+suffix,from:shiftDate(nextDay,-7),to},
    {name:"Seneste 28 dage"+suffix,from:shiftDate(nextDay,-28),to},
    {name:"Seneste 30 dage"+suffix,from:shiftDate(nextDay,-30),to},
    {name:"Seneste 3 måneder"+suffix,from:Temporal.PlainDate.from(nextDay).subtract({months:3}).toString(),to},
    {name:"År til dato"+suffix,from:(recordedThrough || today).slice(0,4)+"-01-01",to:recordedThrough || today},
  ];
}

function periodName(scope: Scope, today: string, recordedThrough: string) {
  return datePresets(today,recordedThrough).find(period=>period.from===scope.from&&period.to===scope.to)?.name??"Valgt periode";
}

export function Workspace({ module }: { module: string }) {
  const router = useRouter();
  const search = useSearchParams();
  const query = search.toString();
  const filters = useMemo(() => new URLSearchParams(query), [query]);
  const health = useLoad<Data>("/system");
  const preferences = useLoad<Data>(health.data ? "/settings" : null);
  const asOf = string(health.data?.asOf ?? health.meta?.as_of);
  const today = localDate(asOf ? new Date(asOf) : undefined);
  const recordedThrough = string(health.data?.recordedThrough);
  const scope = defaultScope(asOf ? new Date(asOf) : undefined);
  if (recordedThrough) {
    scope.to = recordedThrough;
    scope.from = shiftDate(recordedThrough, -27);
  }
  for (const key of scopeFields) {
    const value = filters.get(key);
    if (value && (!["from", "to", "compareFrom", "compareTo"].includes(key) || /^\d{4}-\d{2}-\d{2}$/.test(value))) scope[key] = value;
  }
  const mode = string(health.meta?.data_mode ?? health.data?.mode ?? health.data?.dataMode, "production");
  const localWorkspace = health.data?.desktopProfile === "workspace";
  const appVersion = string(health.data?.appVersion);
  const owner = object(health.data?.owner);
  const ownerInitials = string(owner.initials, "·");
  const ownerName = string(owner.name, "Mit arbejdsrum");
  const trust = useDataTrust(health.data?.connections, today, mode);
  const [collapsed, setCollapsed] = useState(false);
  const [mobileNav, setMobileNav] = useState(false);
  const [palette, setPalette] = useState(false);
  const [filterDialog, setFilterDialog] = useState(false);
  const [dark, setDark] = useState(false);
  const [dirty, setDirty] = useState(false);
  const stored = rows(preferences.data).find(({ data, archivedAt }) => data.kind === "preferences" && !archivedAt)?.data;
  const storedTheme = string(stored?.theme);
  const storedDensity = string(stored?.density);

  useEffect(() => {
    function syncTheme() {
      const preferred = localStorage.getItem("growth-theme") || storedTheme;
      const theme = preferred === "dark" || (preferred === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
      setDark(theme);
      document.documentElement.dataset.theme = theme ? "dark" : "light";
      const density = localStorage.getItem("growth-density") || storedDensity;
      if (density) document.documentElement.dataset.density = density;
    }
    syncTheme();
    window.addEventListener("growth-preferences", syncTheme);
    return () => window.removeEventListener("growth-preferences", syncTheme);
  }, [storedTheme, storedDensity]);
  useEffect(() => {
    function keys(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPalette((value) => !value);
      }
    }
    document.addEventListener("keydown", keys);
    return () => document.removeEventListener("keydown", keys);
  }, []);
  useEffect(() => {
    if (!dirty) return;
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
    }
    function follow(event: MouseEvent) {
      const link = (event.target as Element | null)?.closest("a[href]");
      if (link && !window.confirm("Der er ugemte ændringer. Vil du forlade siden?")) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", follow, true);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", follow, true);
    };
  }, [dirty]);

  const href = (path: string, extra?: Record<string, string | undefined>) => scoped(path, scope, extra);
  const active = modules.find((value) => value.id === module);
  const group = navigation.find((value) => value.items.some((item) => item.id === parentModule(module)));
  const parent = modules.find((value) => value.id === parentModule(module));
  configureCampaignAccounts(health.data?.googleAdsAccounts);
  const context = { module, scope, href, filters, mode, workspaceLive: health.data?.workspaceLive === true, asOf, refreshStatus: health.reload, dirty: setDirty, trust };
  const component = {
    overview: Overview, actions: Actions, budget: Budgets, campaigns: Campaigns, audiences: Audiences, funnel: Funnel, seo: SeoCalendar,
    keywords: Keywords, journeys: PurchaseJourneys, "message-flows": Journeys, assistant: Assistant,
    reports: Reports, connections: Connections, settings: Settings,
  }[module];

  function go(path: string) {
    if (dirty && !window.confirm("Der er ugemte ændringer. Vil du forlade siden?")) return;
    setPalette(false);
    setMobileNav(false);
    router.push(path);
  }
  function applyScope(next: Scope) {
    const nextExtras = Object.fromEntries([...filters.entries()].filter(([key]) => !scopeFields.some((field) => field === key)));
    router.push(scoped("/" + module, next, nextExtras));
    setFilterDialog(false);
  }
  function toggleTheme() {
    const value = dark ? "light" : "dark";
    setDark(!dark);
    localStorage.setItem("growth-theme", value);
    document.documentElement.dataset.theme = value;
  }

  const authBlocked = health.error instanceof ApiError && ([401, 403].includes(health.error.status) || health.error.code.startsWith("auth") || health.error.code === "setup_required");
  return <WorkspaceContext.Provider value={context}>
    <div className="shell" data-collapsed={collapsed}>
      <a href="#main" className="skip-link">Gå til indhold</a>
      <aside className="sidebar" aria-label="Hovednavigation">
        <Sidebar module={module} href={href} collapsed={collapsed} owner={ownerName} ownerInitials={ownerInitials} />
      </aside>
      <div className="workspace">
        <header className="topbar">
          <div className="topbar-start">
            <button className="icon-button mobile-menu" aria-label="Åbn menu" onClick={() => setMobileNav(true)}><Menu size={20} aria-hidden /></button>
            <button className="icon-button desktop-menu" aria-label={collapsed ? "Udvid menu" : "Fold menu sammen"} onClick={() => setCollapsed(!collapsed)}>
              {collapsed ? <PanelLeftOpen size={18} aria-hidden /> : <PanelLeftClose size={18} aria-hidden />}
            </button>
            <span className="top-divider" />
            <div className="breadcrumb"><span>{group?.label}</span><ChevronRight size={14} aria-hidden />{parent && parent.id !== module && <><span>{parent.title}</span><ChevronRight size={14} aria-hidden /></>}<strong>{active?.title}</strong></div>
          </div>
          <div className="topbar-actions">
            <button className="search-launch" onClick={() => setPalette(true)} aria-label="Åbn søgning">
              <Search size={16} aria-hidden /> <span>Søg i arbejdsrummet</span><kbd><Command size={12} aria-hidden /> K</kbd>
            </button>
            <button className="icon-button theme-button" aria-label={dark ? "Skift til lys visning" : "Skift til mørk visning"} onClick={toggleTheme}>{dark ? <Sun size={18} aria-hidden /> : <Moon size={18} aria-hidden />}</button>
            <Link className="avatar" href={href("/settings")} title={ownerName} aria-label="Personlige indstillinger">{ownerInitials}</Link>
          </div>
        </header>
        <main id="main" className="main">
          {!authBlocked && <>
            <div className="scope-bar">
              <button className="scope-date" onClick={() => setFilterDialog(true)} aria-label="Ændr periode og filtre">
                <CalendarDays size={17} aria-hidden /><span className="scope-period"><strong>{periodName(scope,today,recordedThrough)}</strong><small>{dateText(scope.from, false)} – {dateText(scope.to)}</small></span><ChevronDown size={14} aria-hidden />
              </button>
              <button className="scope-filter" onClick={() => setFilterDialog(true)}><Filter size={15} aria-hidden /><span>Filtre</span></button>
              <span className="filter-chips">{(["product", "market", "channel"] as const).filter((field) => scope[field]).map((field) =>
                <button key={field} className="filter-chip" aria-label={`Fjern ${scopeLabels[field].toLowerCase()} ${scope[field]}`} onClick={() => applyScope({ ...scope, [field]: "" })}>
                  {scope[field]}<X size={13} aria-hidden />
                </button>)}
                {scope.compareFrom && scope.compareTo && <button className="filter-chip" aria-label="Fjern sammenligningsperiode" onClick={() => applyScope({ ...scope, compareFrom: "", compareTo: "" })}>Sammenligning<X size={13} aria-hidden /></button>}
              {scope.comparison === "last_year" && <button className="filter-chip" aria-label="Fjern sammenligning med sidste år" onClick={() => applyScope({ ...scope, comparison: "" })}>Sidste år<X size={13} aria-hidden /></button>}
              </span>
              {scope.to >= today && <span className="incomplete-day">Omfatter uafsluttede dage</span>}
              <TrustBar trust={trust} version={appVersion} localWorkspace={localWorkspace} href={href} />
            </div>
            {module === "overview" && health.data && mode !== "demo" && <Onboarding trust={trust} href={href} />}
            {moduleTabs[module] && <nav className="module-tabs" aria-label={`Visninger under ${parent?.title ?? ""}`}>
              {moduleTabs[module].map((tab) => <Link key={tab.id} href={href("/" + tab.id)} aria-current={tab.id === module ? "page" : undefined} className={tab.id === module ? "module-tab active" : "module-tab"}>{tab.title}</Link>)}
            </nav>}
            {component && <ModuleView component={component} key={module} />}
          </>}
          {authBlocked && health.error && <Fault error={health.error} retry={health.reload} />}
        </main>
      </div>
    </div>
    <Drawer open={mobileNav} onOpenChange={setMobileNav} title="Navigation" size="navigation">
      <Sidebar module={module} href={href} collapsed={false} owner={ownerName} ownerInitials={ownerInitials} onSelect={() => setMobileNav(false)} />
    </Drawer>
    <SearchPalette open={palette} onOpenChange={setPalette} select={(route) => go(href(route))} />
    <Drawer open={filterDialog} onOpenChange={setFilterDialog} title="Periode og filtre" description={dimensionHelp[module]}>
      {filterDialog && <FilterForm scope={scope} apply={applyScope} today={today} recordedThrough={recordedThrough} />}
    </Drawer>
  </WorkspaceContext.Provider>;
}

function ModuleView({ component: Component }: { component: () => ReactNode }) {
  return <Component />;
}

function Sidebar({ module, href, collapsed, owner, ownerInitials, onSelect }: { module: string; href: WorkspaceState["href"]; collapsed: boolean; owner: string; ownerInitials: string; onSelect?: () => void }) {
  return <>
    <Link className="brand" href={href("/overview")} onClick={onSelect} title="Intelligence & Growth">
      <span className="brand-icon"><BrandIcon size={24} strokeWidth={2.25} aria-hidden /></span>
      <span className="brand-name">Intelligence <span>&amp; Growth</span></span>
    </Link>
    <nav className="nav-groups">{navigation.map((group) => <div key={group.label} className="nav-group">
      <p>{group.label}</p>
      {group.items.map(({ id, title: label, icon: Icon }) => <Link key={id} className={`nav-link ${parentModule(module) === id ? "nav-active" : ""}`}
        aria-current={module === id ? "page" : parentModule(module) === id ? "true" : undefined} title={collapsed ? label : undefined} href={href("/" + id)} onClick={onSelect}>
        <Icon size={17} strokeWidth={1.8} aria-hidden /><span>{label}</span>
      </Link>)}
    </div>)}</nav>
    <div className="sidebar-footer">
      <span className="avatar avatar-sidebar" aria-hidden>{ownerInitials}</span>
      <span><strong>{owner}</strong><span>Mit arbejdsrum</span></span>
    </div>
  </>;
}

function FilterForm({ scope, apply, today, recordedThrough }: { scope: Scope; apply: (value: Scope) => void; today: string; recordedThrough: string }) {
  const [draft, setDraft] = useState(scope);
  const categoryResponse = useLoad<Data>("/settings");
  const categoryEntries = rows(categoryResponse.data).filter((entry) => entry.data.kind === "category" && !entry.archivedAt);
  const set = (field: keyof Scope, value: string) => setDraft((previous) => ({ ...previous, [field]: value }));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const result = { ...draft };
    for (const field of scopeFields) result[field] = string(values.get(field), draft[field]);
    if (result.from && result.to && result.from <= result.to &&
      ((result.comparison !== "manual" && !result.compareFrom && !result.compareTo) || (result.compareFrom && result.compareTo && result.compareFrom <= result.compareTo))) apply(result);
  }
  return <form className="form" onSubmit={submit}>
    <div className="button-row">
      {datePresets(today,recordedThrough).map(({name,from,to})=><button key={name} type="button" className="button small" onClick={()=>setDraft({...draft,from,to})}>{name}</button>)}
    </div>
    <label className="field"><span>Sammenlign med</span><select name="comparison" value={draft.compareFrom && draft.compareTo ? "manual" : draft.comparison || "previous"} onChange={(event) => setDraft({ ...draft, comparison: event.target.value, compareFrom: "", compareTo: "" })}>
      <option value="previous">Forrige lige lange periode</option><option value="last_year">Samme periode sidste år</option><option value="manual">Manuel sammenligningsperiode</option>
    </select></label>
    <div className="form-grid">{(["from", "to", "compareFrom", "compareTo"] as const).filter((field) => !field.startsWith("compare") || draft.comparison === "manual" || Boolean(draft.compareFrom && draft.compareTo)).map((field) => <label className="field" key={field}>
      <span>{scopeLabels[field]}</span><input name={field} type="date" value={draft[field]} required={field === "from" || field === "to"} onChange={(event) => set(field, event.target.value)} />
    </label>)}</div>
    {(draft.from > draft.to || Boolean(draft.compareFrom) !== Boolean(draft.compareTo) || (!!draft.compareTo && draft.compareFrom > draft.compareTo)) && <p className="field-error" role="alert">Kontrollér rækkefølgen og udfyld begge datoer for en sammenligning.</p>}
    <div className="form-grid">{(["product", "market", "channel"] as const).map((field) => <label className="field" key={field}>
      <span>{scopeLabels[field]}</span><input name={field} value={draft[field]} list={`filter-${field}`} onChange={(event) => set(field, event.target.value)} placeholder="Alle" />
      <datalist id={`filter-${field}`}>{categoryEntries.filter((entry) => entry.data.dimension === field).map((entry) => <option key={entry.id} value={string(entry.data.value ?? entry.data.name)}>{title(entry)}</option>)}</datalist>
    </label>)}</div>
    <p className="muted">Start og slut er inklusive og følger Europe/Copenhagen.</p>
    <div className="form-footer"><button className="button primary">Anvend filtre</button></div>
  </form>;
}

function SearchPalette({ open, onOpenChange, select }: { open: boolean; onOpenChange: (value: boolean) => void; select: (path: string) => void }) {
  const { href } = useWorkspace();
  const [query, setQuery] = useState("");
  const [lookup, setLookup] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setLookup(query.trim()), 220);
    return () => clearTimeout(timer);
  }, [query]);
  const response = useLoad<Data>(open && lookup.length > 1 ? scoped("/search", {}, { q: lookup }) : null);
  const localResults = modules.filter(({ title: label }) => label.toLocaleLowerCase("da-DK").includes(query.toLocaleLowerCase("da-DK")));
  const matches = array<Data>(object(response.data).items ?? object(response.data).results ?? response.data);
  return <Drawer open={open} onOpenChange={onOpenChange} title="Søg i arbejdsrummet" size="modal">
    <div className="search-field"><Search size={18} aria-hidden /><input autoFocus aria-label="Søg efter modul eller registrering" placeholder="Søg efter modul, kampagne eller beslutning" value={query} onChange={(event) => setQuery(event.target.value)}
      onKeyDown={(event) => { if (event.key === "Enter" && localResults.length === 1) select(href("/" + localResults[0].id)); }} /></div>
    <div className="search-results">{localResults.map(({ id, title: label, icon: Icon }) => <button key={id} onClick={() => select(href("/" + id))}><Icon size={17} aria-hidden />{label}<ArrowUpRight size={15} aria-hidden /></button>)}
      {matches.map((item, index) => {
        const record = object(item.data);
        const path = dataRoutes[string(item.kind)] ?? string(item.route).replace(/^\//, "");
        const destination = modules.find(({ id }) => id === path);
        if (!destination) return null;
        return <button key={string(item.id, String(index))} onClick={() => select(href("/" + path, { id: string(item.id), kind: item.kind === "seo_check" ? "check" : undefined }))}><CircleHelp size={17} aria-hidden />
          <span>{string(item.title ?? item.name ?? record.title ?? record.name, "Registrering")} <small className="muted">· {destination.title}</small></span><ArrowUpRight size={15} aria-hidden /></button>;
      })}
      {query && !response.loading && !localResults.length && !matches.length && <p className="muted">Ingen match for “{query}”.</p>}
    </div>
  </Drawer>;
}
