import {
  Activity, CalendarDays, CircleGauge, ClipboardCheck, Database, Filter,
  LayoutDashboard, Megaphone, Route, Search, Settings2, Sparkles, UsersRound, Wallet,
} from "lucide-react";

export const navigation = [
  { label: "Dagligt", items: [
    { id: "overview", title: "Mit overblik", icon: LayoutDashboard },
    { id: "actions", title: "Handlinger", icon: ClipboardCheck },
  ] },
  { label: "Performance", items: [
    { id: "campaigns", title: "Kampagner", icon: Megaphone },
    { id: "budget", title: "Økonomi", icon: Wallet },
    { id: "keywords", title: "SEO og søgeord", icon: Search },
  ] },
  { label: "Indsigt", items: [
    { id: "journeys", title: "Købsrejser", icon: Route },
    { id: "audiences", title: "Målgrupper", icon: UsersRound },
    { id: "reports", title: "Rapporter", icon: Activity },
    { id: "assistant", title: "AI-assistent", icon: Sparkles },
  ] },
  { label: "System", items: [
    { id: "connections", title: "Data og forbindelser", icon: Database },
    { id: "settings", title: "Indstillinger", icon: Settings2 },
  ] },
] as const;

/** Moduler, der vises som faner under et menupunkt. Adresserne er uændrede. */
export const subModules = [
  { id: "funnel", title: "Funnel", icon: Filter, parent: "campaigns" },
  { id: "seo", title: "SEO-kalender", icon: CalendarDays, parent: "keywords" },
] as const;

export const moduleTabs: Record<string, ReadonlyArray<{ id: string; title: string }>> = {
  campaigns: [{ id: "campaigns", title: "Kampagner" }, { id: "funnel", title: "Funnel" }],
  funnel: [{ id: "campaigns", title: "Kampagner" }, { id: "funnel", title: "Funnel" }],
  keywords: [{ id: "keywords", title: "Søgeord" }, { id: "seo", title: "SEO-kalender" }],
  seo: [{ id: "keywords", title: "Søgeord" }, { id: "seo", title: "SEO-kalender" }],
};

export function parentModule(id: string) {
  return subModules.find((entry) => entry.id === id)?.parent ?? id;
}

export const modules = [...navigation.flatMap((group) => [...group.items]), ...subModules];
export const moduleNames = [...modules.map(({ id }) => id), "message-flows"];
export const BrandIcon = CircleGauge;
export const dataRoutes: Record<string, string> = {
  action: "actions", budget: "budget", audience: "audiences", campaign: "campaigns", seo: "seo", seo_check: "seo",
  journey: "message-flows", keyword: "keywords",
  report: "reports", connection: "connections", setting: "settings",
};
