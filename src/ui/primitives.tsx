"use client";

import * as Dialog from "@radix-ui/react-dialog";
import Link from "next/link";
import { ArrowDown, ArrowUp, ArrowUpDown, CircleAlert, CircleCheck, CircleHelp, Clock3, LoaderCircle, X } from "lucide-react";
import { flexRender, getCoreRowModel, getSortedRowModel, useReactTable, type ColumnDef, type SortingState, type VisibilityState } from "@tanstack/react-table";
import { useRef, useState, type ReactNode } from "react";
import { ApiError, array, count, dateText, object, string, type Data } from "./api";

const translations: Record<string, string> = {
  ok: "Komplet", complete: "Komplet", partial: "Delvis dækning", missing: "Mangler data", stale: "Forældet",
  not_applicable: "Ikke relevant", withheld: "Tilbageholdt", unsupported_dimension: "Opdeling understøttes ikke",
  not_configured: "Opsætning kræves", configured: "Konfigureret", unverified: "Afventer kontrol", working: "Virker",
  permission_denied: "Mangler tilladelse", forbidden: "Mangler tilladelse", paused: "Pauset", queued: "I kø", running: "Kører",
  pending: "Afventer", retry_wait: "Afventer genforsøg", failed: "Fejl", error: "Fejl", cancelled: "Afbrudt", canceled: "Afbrudt", succeeded: "Gennemført",
  completed: "Afsluttet", ready_to_fit: "Klar til træning", insufficient_history: "Utilstrækkelig historik",
  invalid_dataset: "Ugyldigt datasæt", not_connected: "Ingen datakilde", diagnostics_failed: "Diagnostik ikke bestået",
  review_required: "Afventer vurdering", validated: "Valideret", not_estimable: "Ikke beregnelig",
  draft: "Kladde", designed: "Designet", collecting: "Indsamler data", awaiting_maturation: "Afventer modning",
  analysing: "Analyserer", invalidated: "Ugyldig", abandoned: "Forladt", descriptive: "Beskrivende",
  positive: "Positiv", negative: "Negativ", inconclusive: "Uafklaret", noninferior: "Inden for tolereret nedgang",
  archived: "Arkiveret", active: "Aktiv", calculated: "Beregnet", new: "Ny", investigating: "Undersøges", decided: "Besluttet", planned: "Planlagt",
  done: "Udført", follow_up: "Afventer opfølgning", awaiting_followup: "Afventer opfølgning", closed: "Afsluttet", dismissed: "Afvist", rejected: "Afvist",
  on_target: "Med valgt buffer", buffer_met: "Med valgt buffer", recommended: "Inden anbefalet vindue", recommended_window: "Inden anbefalet vindue", minimum: "Inden minimumsfrist", minimum_only: "Efter anbefalet vindue", minimum_met: "Inden minimumsfrist", too_late: "Efter minimumsfrist",
  late: "For sent", critical: "Kritisk forsinket", not_calculable: "Ikke beregnelig",
  awareness: "Awareness", consideration: "Consideration", conversion: "Conversion", retention: "Retention",
  unknown: "Ukendt", service: "Service", marketing: "Marketing", infeasible: "Umulig fordeling", fitting: "Træner",
  demo: "Demonstrationsdata", production: "Produktionsdata", create: "Oprettet", update: "Opdateret",
};
export function statusLabel(value: unknown): string {
  const key = string(value);
  return translations[key] ?? (key ? key.replaceAll("_", " ") : "Ukendt");
}

export function Status({ value, label }: { value: unknown; label?: string }) {
  const key = string(value);
  const good = ["ok", "complete", "working", "succeeded", "completed", "validated", "positive", "noninferior", "on_target", "buffer_met", "calculated", "done", "closed"].includes(key);
  const bad = ["failed", "error", "late", "too_late", "critical", "diagnostics_failed", "permission_denied", "invalidated", "invalid_dataset", "infeasible"].includes(key);
  const attention = ["partial", "stale", "missing", "review_required", "insufficient_history", "not_configured", "unknown", "inconclusive", "minimum", "minimum_only"].includes(key);
  const Icon = good ? CircleCheck : bad ? CircleAlert : attention ? Clock3 : CircleHelp;
  return <span className={`status ${good ? "status-good" : bad ? "status-bad" : attention ? "status-attention" : "status-neutral"}`}><Icon size={13} aria-hidden />{label ?? statusLabel(value)}</span>;
}

export function Loading({ children = "Henter data…" }: { children?: ReactNode }) {
  return <div className="notice loading" role="status"><LoaderCircle size={18} aria-hidden />{children}</div>;
}

export function Fault({ error, retry }: { error: Error; retry?: () => void }) {
  if (error instanceof ApiError && error.code === "desktop_session_required") {
    return <div className="notice fault" role="alert"><CircleAlert size={20} aria-hidden /><div><strong>Det lokale arbejdsrum kræver pc-programmet</strong><p>{error.message}</p></div></div>;
  }
  if (error instanceof ApiError && (error.status === 401 || error.code === "setup_required" || error.code === "auth_setup_required" || error.code === "auth_not_configured")) {
    return <div className="notice fault" role="alert">
      <CircleAlert size={20} aria-hidden /><div><strong>{error.code.includes("setup") || error.code.includes("configured") ? "Opsætning kræves" : "Log ind for at fortsætte"}</strong>
      <p>{error.message}</p></div>
      {error.code.includes("setup") || error.code.includes("configured") ? null : <Link className="button primary" href="/auth/login" prefetch={false}>Log ind</Link>}
    </div>;
  }
  const details = error instanceof ApiError ? error.fields : undefined;
  return <div className="notice fault" role="alert"><CircleAlert size={20} aria-hidden /><div><strong>{error instanceof ApiError && error.code === "version_conflict" ? "En nyere version findes" : "Handlingen kunne ikke gennemføres"}</strong><p>{error.message}</p>
    {details ? <Details data={details} /> : null}
  </div>{retry ? <button className="button" onClick={retry}>Prøv igen</button> : null}</div>;
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty"><span className="empty-icon"><CircleHelp size={20} aria-hidden /></span><div><strong>{title}</strong>{children ? <p>{children}</p> : null}</div>{action}</div>;
}

export function PageHeader({ title, description, action, children }: {
  title: string; description?: string; action?: ReactNode; children?: ReactNode;
}) {
  return <header className="page-heading">
    <div><h1>{title}</h1>{description && <p>{description}</p>}{children}</div>{action && <div className="page-heading-action">{action}</div>}
  </header>;
}

export function Card({ title, subtitle, action, children, className = "" }: {
  title?: ReactNode; subtitle?: ReactNode; action?: ReactNode; children: ReactNode; className?: string;
}) {
  return <section className={`card ${className}`}>
    {(title || action || subtitle) && <header className="card-title"><div>{title && <h2>{title}</h2>}{subtitle && <p>{subtitle}</p>}</div>{action}</header>}
    {children}
  </section>;
}

export function Drawer({ open, onOpenChange, title, description, children, size = "drawer", focusTarget }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; description?: string; children: ReactNode; size?: "drawer" | "modal" | "navigation";
  focusTarget?: () => HTMLElement | null;
}) {
  const prior = useRef<HTMLElement | null>(null);
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className="drawer-overlay" />
      <Dialog.Content className={`dialog ${size}`}
        onOpenAutoFocus={() => { prior.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }}
        onCloseAutoFocus={(event) => {
          const original = prior.current;
          const alternate = focusTarget?.();
          const target = original?.isConnected && original !== document.body ? original : alternate;
          if (target) {
            event.preventDefault();
            target.focus({ preventScroll: true });
          }
        }}
      >
        <header className="drawer-head">
          <div><Dialog.Title>{title}</Dialog.Title><Dialog.Description className={description ? "" : "visually-hidden"}>{description ?? title}</Dialog.Description></div>
          <Dialog.Close className="icon-button" aria-label="Luk"><X size={20} aria-hidden /></Dialog.Close>
        </header>
        <div className="drawer-content">{children}</div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function DataTable<T>({ data, columns, caption, onRow, customizable = true, columnVisibility, onColumnVisibility, sortingState, onSortingState, columnOrder, onColumnOrder }: {
  data: T[]; columns: ColumnDef<T, unknown>[]; caption: string; onRow?: (value: T) => void; customizable?: boolean;
  columnVisibility?: VisibilityState; onColumnVisibility?: (value: VisibilityState) => void; sortingState?: SortingState; onSortingState?: (value: SortingState) => void;
  columnOrder?: string[]; onColumnOrder?: (value: string[]) => void;
}) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const [visibility, setVisibility] = useState<VisibilityState>({});
  const table = useReactTable({
    data, columns, state: { sorting: sortingState ?? sorting, columnVisibility: columnVisibility ?? visibility, columnOrder: columnOrder ?? [] },
    onSortingChange: (updater) => {
      const value = typeof updater === "function" ? updater(sortingState ?? sorting) : updater;
      setSorting(value);
      onSortingState?.(value);
    },
    onColumnVisibilityChange: (updater) => {
      const value = typeof updater === "function" ? updater(columnVisibility ?? visibility) : updater;
      setVisibility(value);
      onColumnVisibility?.(value);
    },
    getCoreRowModel: getCoreRowModel(), getSortedRowModel: getSortedRowModel(),
  });
  const ordered = table.getAllLeafColumns();
  function moveColumn(index: number, direction: number) {
    const ids = ordered.map(({ id }) => id);
    const neighbor = index + direction;
    [ids[index], ids[neighbor]] = [ids[neighbor], ids[index]];
    onColumnOrder?.(ids);
  }
  return <div className="table-container">
    {customizable && <details className="column-chooser">
      <summary>Kolonner</summary><div className="column-options">
        {ordered.map((column, index) => {
          const label = typeof column.columnDef.header === "string" ? column.columnDef.header : column.id;
          return <div key={column.id} className="arrange-row"><label><input type="checkbox" checked={column.getIsVisible()} disabled={!column.getCanHide()} onChange={column.getToggleVisibilityHandler()} />{label}</label>
            {onColumnOrder && <span className="button-row">
              <button className="icon-button" aria-label={`Flyt kolonnen ${label} tidligere`} disabled={index === 0} onClick={() => moveColumn(index, -1)}><ArrowUp size={14} aria-hidden /></button>
              <button className="icon-button" aria-label={`Flyt kolonnen ${label} senere`} disabled={index === ordered.length - 1} onClick={() => moveColumn(index, 1)}><ArrowDown size={14} aria-hidden /></button>
            </span>}
          </div>;
        })}
      </div>
    </details>}
    <div className="table-scroll" tabIndex={0} role="region" aria-label={caption}>
      <table>
        <caption className="visually-hidden">{caption}</caption>
        <thead>{table.getHeaderGroups().map((group) => <tr key={group.id}>{group.headers.map((header) => <th key={header.id} scope="col" aria-sort={header.column.getIsSorted() === "asc" ? "ascending" : header.column.getIsSorted() === "desc" ? "descending" : undefined}>
          {header.isPlaceholder ? null : header.column.getCanSort() ? <button className="table-sort" onClick={header.column.getToggleSortingHandler()}>
            {flexRender(header.column.columnDef.header, header.getContext())}
            {header.column.getIsSorted() === "asc" ? <ArrowUp size={12} aria-hidden /> : header.column.getIsSorted() === "desc" ? <ArrowDown size={12} aria-hidden /> : <ArrowUpDown size={12} aria-hidden />}
          </button> : flexRender(header.column.columnDef.header, header.getContext())}
        </th>)}</tr>)}</thead>
        <tbody>{table.getRowModel().rows.map((row) => <tr key={row.id} onClick={onRow ? () => onRow(row.original) : undefined} className={onRow ? "selectable-row" : undefined}>
          {row.getVisibleCells().map((cell) => <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
  </div>;
}

const detailsLabels: Record<string, string> = {
  status: "Status", reason: "Begrundelse", coverage: "Dækning", sources: "Kilder", source: "Kilde", value: "Værdi", asOf: "Opgjort",
  numerator: "Tæller", denominator: "Nævner", warnings: "Bemærkninger", issues: "Bemærkninger", type: "Type", count: "Antal",
  definition: "Definition", comparison: "Sammenligning", plannedToDate: "Planlagt til de samme dage", paceRatio: "Forbrug i forhold til plan", projectedTotal: "Skøn for forbrug ved periodens slutning",
  remainingBudget: "Restbudget", disposableRemaining: "Disponibelt restbudget", remainingDailyAllowance: "Vejledende dagsbudget",
  treatment: "Behandling", control: "Kontrol", interval: "Interval", lower: "Nedre grænse", upper: "Øvre grænse", estimate: "Estimat",
  incremental: "Ekstra udfald", relative_lift: "Relativ lift", risk_difference: "Rateforskel", conclusion: "Konklusion", result: "Resultat",
  diagnostics: "Diagnostik", snapshot: "Datasnapshot", artifact: "Modelartefakt", assumptions: "Antagelser",
  technical: "Teknisk kontrol", isIndexed: "Indekseret", canonical: "Canonical", capabilities: "Kapabiliteter",
  urgency: "Frist", impact: "Betydning", effort: "Indsats", evidence: "Datagrundlag", weights: "Vægte", score: "Prioritetsscore",
  httpStatus: "HTTP-status", noindex: "Noindex", observedAt: "Kontrolleret", missing: "Manglende felter",
};

export function displayPrimitive(value: unknown, key = ""): ReactNode {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "Ja" : "Nej";
  if (typeof value === "number") return count(value, 7);
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) return dateText(value);
    if (key === "status" || key === "conclusion") return statusLabel(value);
    return value;
  }
  return null;
}

export function Details({ data, depth = 0 }: { data: unknown; depth?: number }) {
  if (depth > 6) return <span className="muted">Se den fulde værdi i eksporten.</span>;
  if (Array.isArray(data)) {
    const values = array(data);
    if (!values.length) return <span className="muted">Ingen poster</span>;
    return <ol className="detail-list">
      {values.slice(0, 100).map((item, index) => <li key={index}><Details data={item} depth={depth + 1} /></li>)}
      {values.length > 100 && <li>Viser 100 af {count(values.length)} poster.</li>}
    </ol>;
  }
  if (data && typeof data === "object") {
    return <dl className="details-grid">
      {Object.entries(object(data)).map(([key, value]) => <div key={key}><dt>{detailsLabels[key] ?? key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ")}</dt>
        <dd>{value && typeof value === "object" ? <Details data={value} depth={depth + 1} /> : displayPrimitive(value, key)}</dd></div>)}
    </dl>;
  }
  return <>{displayPrimitive(data)}</>;
}

export function Definition({ values }: { values: Array<{ label: string; value: ReactNode }> }) {
  return <dl className="definition">{values.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

export function SelectField({ name, label, choices, value, onChange }: {
  name: string; label: string; choices: Array<{ value: string; label: string }>; value: string; onChange: (value: string) => void;
}) {
  return <label className="field"><span>{label}</span><select name={name} value={value} onChange={(event) => onChange(event.target.value)}>
    {choices.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
  </select></label>;
}

export function EvidenceList({ data, onEvidence }: { data: unknown; onEvidence?: (value: Data) => void }) {
  const values = array<Data>(data);
  if (!values.length) return <p className="muted">Der er ingen knyttet evidens.</p>;
  return <ul className="evidence-list">{values.map((value, index) => <li key={string(value.id, String(index))}>
    {onEvidence ? <button className="text-button" type="button" onClick={() => onEvidence(value)}>{string(value.label ?? value.title ?? value.id, "Datagrundlag")}</button>
      : <><strong>{string(value.label ?? value.title ?? value.id, "Datagrundlag")}</strong><Details data={value} /></>}
  </li>)}</ul>;
}
