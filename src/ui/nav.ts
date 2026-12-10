import {
  Activity, CalendarDays, CircleGauge, ClipboardCheck, Database, Filter,
  LayoutDashboard, Megaphone, Route, Search, Settings2, Sparkles, UsersRound, Wallet,
} from "lucide-react";

export const navigation = [
  { label: "Arbejdsrum", items: [
    { id: "overview", title: "Mit overblik", icon: LayoutDashboard },
    { id: "actions", title: "Handlinger", icon: ClipboardCheck },
    { id: "campaigns", title: "Kampagner", icon: Megaphone },
    { id: "budget", title: "Økonomi", icon: Wallet },
    { id: "audiences", title: "Målgrupper", icon: UsersRound },
    { id: "funnel", title: "Funnel", icon: Filter },
    { id: "seo", title: "SEO-kalender", icon: CalendarDays },
    { id: "keywords", title: "Søgeord", icon: Search },
  ] },
  { label: "Analyse", items: [
    { id: "journeys", title: "Købsrejser", icon: Route },
    { id: "assistant", title: "AI-assistent", icon: Sparkles },
    { id: "reports", title: "Rapporter", icon: Activity },
  ] },
  { label: "Administration", items: [
    { id: "connections", title: "Data og forbindelser", icon: Database },
    { id: "settings", title: "Indstillinger", icon: Settings2 },
  ] },
] as const;

export const modules = navigation.flatMap((group) => [...group.items]);
export const moduleNames = [...modules.map(({ id }) => id), "message-flows"];
export const BrandIcon = CircleGauge;
export const dataRoutes: Record<string, string> = {
  action: "actions", budget: "budget", audience: "audiences", campaign: "campaigns", seo: "seo", seo_check: "seo",
  journey: "message-flows", keyword: "keywords",
  report: "reports", connection: "connections", setting: "settings",
};
