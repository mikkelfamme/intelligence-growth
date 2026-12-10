"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Archive, CircleCheck, Copy, FileClock, Plus, RotateCcw, Save } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useForm, type UseFormReturn } from "react-hook-form";
import type { ColumnDef, SortingState, VisibilityState } from "@tanstack/react-table";
import {
  array, dateText, object, request, rows, scoped, string, title, useLoad, type Collection, type Data, type Entry,
} from "./api";
import { Card, DataTable, Details, displayPrimitive, Drawer, Empty, Fault, Loading, PageHeader, Status } from "./primitives";
import { useUnsaved, useWorkspace } from "./workspace";

export type Choice = { value: string; label: string };
export type InputField = {
  name: string; label: string; type?: "text" | "textarea" | "date" | "datetime-local" | "number" | "decimal" | "url" | "select" | "multi" | "checkbox" | "json";
  required?: boolean; help?: string; full?: boolean; choices?: Choice[]; min?: number; max?: number; default?: unknown; scalarKey?: "amount" | "id"; advanced?: boolean;
};
export type ExtraColumn = { name: string; label: string; render?: (entry: Entry, refresh: () => void) => ReactNode };

export function options(...pairs: [string, string][]): Choice[] {
  return pairs.map(([value, label]) => ({ value, label }));
}

export function editableValues(fields: InputField[], initial: Data = {}): Data {
  const values: Data = {};
  const custom = object(initial.customFields);
  for (const field of fields) {
    const existing = field.name.startsWith("customFields.") ? custom[field.name.slice(13)] : initial[field.name];
    let value = existing ?? field.default ?? (field.type === "checkbox" ? false : field.type === "multi" ? [] : "");
    if (field.scalarKey && typeof value === "object") value = object(value)[field.scalarKey] ?? "";
    if (field.type === "json" && value !== "") value = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    if (field.type === "date" && typeof value === "string") value = value.slice(0, 10);
    if (field.type === "select" && typeof value === "string" && value && field.choices && !field.choices.some((item) => item.value === value)) {
      const approximate = value.toLocaleLowerCase("da-DK").replaceAll("-", "_");
      value = field.choices.find((item) => item.value === approximate || item.label.toLocaleLowerCase("da-DK") === approximate)?.value ?? value;
    }
    if (field.name.startsWith("customFields.")) {
      values.customFields = { ...object(values.customFields), [field.name.slice(13)]: value };
    } else {
      values[field.name] = value;
    }
  }
  return values;
}

export function coerceValues(fields: InputField[], supplied: Data): Data {
  const result: Data = {};
  const custom = object(supplied.customFields);
  for (const field of fields) {
    const customField = field.name.startsWith("customFields.");
    const key = customField ? field.name.slice(13) : field.name;
    let value = customField ? custom[key] : supplied[key];
    if (field.type === "json" && typeof value === "string" && value.trim()) {
      try {
        value = JSON.parse(value);
      } catch {
        throw new Error(`${field.label} indeholder ugyldige JSON-data.`);
      }
    }
    if (field.type === "number" && value !== "" && value !== undefined) value = typeof value === "number" ? value : Number(String(value).replace(",", "."));
    if (field.type === "decimal" && typeof value === "string") value = value.trim().replace(",", ".");
    if (value === "") {
      if (customField || field.type === "textarea") value = "";
      else value = undefined;
    }
    if (value === undefined) continue;
    if (customField) result.customFields = { ...object(result.customFields), [key]: value };
    else result[key] = value;
  }
  return result;
}

function customInput(entry: Entry): InputField {
  const value = entry.data;
  const dataType = string(value.type ?? value.dataType);
  const type = ({
    text: "text", long_text: "textarea", textarea: "textarea", integer: "number", decimal: "decimal", currency: "decimal",
    date: "date", choice: "select", select: "select", multiselect: "multi", multi_select: "multi", boolean: "checkbox", url: "url", relation: "text",
  } as Record<string, InputField["type"]>)[dataType] ?? "text";
  return {
    name: "customFields." + string(value.fieldId ?? value.key, entry.id), label: string(value.name, "Eget felt"), type,
    help: string(value.help ?? value.description, dataType === "relation" ? "Indtast id for et eksisterende objekt." : ""),
    default: value.defaultValue, scalarKey: dataType === "relation" ? "id" : dataType === "currency" ? "amount" : undefined,
    required: value.required === true,
    choices: array(value.options).map((item) => {
      const record = object(item);
      return { value: string(record.value ?? record.id ?? item), label: string(record.label ?? record.value ?? item) };
    }),
  };
}

export function useCustomRecordFields(customKind?: string) {
  const settings = useLoad<Collection>(customKind ? "/settings" : null);
  return useMemo(() => rows(settings.data).filter(({ data, archivedAt }) => !archivedAt
    && ["custom_field", "custom-field"].includes(string(data.kind))
    && string(data.entityType ?? data.entity) === customKind).map(customInput), [settings.data, customKind]);
}

export function RecordFields({ fields, form }: { fields: InputField[]; form: UseFormReturn<Data> }) {
  const { register, getValues, formState: { errors } } = form;
  return <div className="form-grid mobile-stack">{fields.map((field) => {
      const registration = register(field.name, { required: field.required && field.type !== "checkbox" ? "Udfyld feltet." : false, min: field.min, max: field.max });
      const message = field.name.startsWith("customFields.")
        ? object(object(errors.customFields)[field.name.slice(13)]).message
        : object(errors[field.name]).message;
      const helpId = field.help ? "help-" + field.name : undefined;
      const info = { "aria-describedby": helpId, "aria-invalid": Boolean(message), required: field.required && field.type !== "checkbox" };
      if (field.type === "multi") return <fieldset className="choice-list full" key={field.name}><legend>{field.label}</legend>
        {field.choices?.map(({ value, label }) => <label key={value}><input type="checkbox" value={value} {...registration} defaultChecked={array(getValues(field.name)).includes(value)} />{label}</label>)}
        {field.help && <span id={helpId} className="field-help">{field.help}</span>}</fieldset>;
      if (field.type === "checkbox") return <label className="field field-checkbox" key={field.name}><input type="checkbox" {...registration} {...info} />{field.label}</label>;
      return <label className={`field ${field.full || field.type === "textarea" || field.type === "json" ? "full" : ""}`} key={field.name}>
        <span>{field.label}</span>
        {field.type === "textarea" || field.type === "json"
          ? <textarea className={field.type === "json" ? "mono" : undefined} rows={field.type === "json" ? 5 : 3} {...registration} {...info} />
          : field.type === "select" ? <select {...registration} {...info}>
            {!field.required && <option value="">Vælg</option>}{field.choices?.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select> : <input type={field.type === "decimal" ? "text" : field.type ?? "text"} inputMode={field.type === "decimal" ? "decimal" : undefined}
            step={field.type === "number" ? "any" : undefined} min={field.min} max={field.max} {...registration} {...info} />}
        {field.help && <span id={helpId} className="field-help">{field.help}</span>}
        {message ? <span className="field-error" role="alert">{string(message)}</span> : null}
      </label>;
    })}</div>;
}

export function RecordEditor({ route, entry, fields, initial, onSaved, label = "Gem", transform, customKind, children, additionalDirty = false }: {
  route: string; entry?: Entry; fields: InputField[]; initial?: Data; onSaved: (value: Entry) => void;
  label?: string; transform?: (value: Data) => Data; customKind?: string; children?: ReactNode; additionalDirty?: boolean;
}) {
  const customFields = useCustomRecordFields(customKind);
  const activeFields = useMemo(() => [...fields, ...customFields], [fields, customFields]);
  const defaults = useMemo(() => editableValues(activeFields, entry?.data ?? initial), [activeFields, entry, initial]);
  const form = useForm<Data>({ defaultValues: defaults });
  const { handleSubmit, reset, formState: { isDirty } } = form;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error>();
  const [saved, setSaved] = useState(false);
  const mutation = useRef<{ json: string; key: string } | null>(null);
  const lastDefaults = useRef<Data>(defaults);
  const baseVersion = useRef(entry?.version);
  const dirty = isDirty || additionalDirty;
  useUnsaved(dirty);
  useEffect(() => {
    if (!isDirty) baseVersion.current = entry?.version;
    if (JSON.stringify(lastDefaults.current) !== JSON.stringify(defaults)) {
      lastDefaults.current = defaults;
      reset(defaults, { keepDirtyValues: true });
    }
  }, [defaults, entry?.version, isDirty, reset]);

  async function submit(input: Data) {
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      const clean = coerceValues(activeFields, input);
      const fields = transform?.(clean) ?? clean;
      const body = entry ? { version: baseVersion.current ?? entry.version, ...fields } : fields;
      const json = JSON.stringify(body);
      if (mutation.current?.json !== json) mutation.current = { json, key: crypto.randomUUID() };
      const { data } = await request<Entry>(entry ? route + "/" + entry.id : route, {
        method: entry ? "PATCH" : "POST", body, key: mutation.current.key,
      });
      reset(editableValues(activeFields, data.data));
      setSaved(true);
      onSaved(data);
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Registreringen kunne ikke gemmes."));
    } finally {
      setBusy(false);
    }
  }

  const advanced = activeFields.filter((field) => field.advanced);
  return <form className="form" data-unsaved={dirty} onSubmit={(event) => void handleSubmit(submit)(event)}>
    <RecordFields fields={activeFields.filter((field) => !field.advanced)} form={form} />
    {children}
    {advanced.length > 0 && <details className="disclosure"><summary>Avancerede indstillinger</summary><RecordFields fields={advanced} form={form} /></details>}
    {error && <Fault error={error} />}
    {saved && <div className="notice success" role="status"><CircleCheck size={16} aria-hidden />Ændringer er gemt.</div>}
    <div className="form-footer">{dirty && <span className="muted">Ugemte ændringer</span>}<button className="button primary" disabled={busy}>
      <Save size={15} aria-hidden />{busy ? "Gemmer…" : label}
    </button></div>
  </form>;
}

type ModuleProps = {
  route: string; title: string; description: string; tableTitle?: string; singular: string; addLabel?: string; fields: InputField[];
  columns?: ExtraColumn[]; before?: ReactNode; after?: ReactNode; toolbar?: ReactNode; customKind?: string; initial?: Data;
  hideCreate?: boolean; createEditor?: (onSaved: (value: Entry) => void) => ReactNode;
  filterRows?: (entry: Entry) => boolean;
  details?: (entry: Entry, refresh: () => void) => ReactNode; transform?: (value: Data) => Data;
};

export function RecordModule(props: ModuleProps) {
  const { route, singular, fields } = props;
  const { href, scope, filters, module } = useWorkspace();
  const router = useRouter();
  const [archived, setArchived] = useState(false);
  const entity = filters.get("id");
  const creating = filters.get("new") === "1" && (!props.hideCreate || Boolean(props.createEditor));
  const response = useLoad<Collection>(scoped(route, scope, archived ? { archived: "true" } : {}));
  const remote = useLoad<Entry>(entity && entity !== "new" ? route + "/" + encodeURIComponent(entity) : null);
  const reloadList = response.reload;
  const reloadDetail = remote.reload;
  const refresh = useCallback(() => { reloadList(); reloadDetail(); }, [reloadList, reloadDetail]);
  const [editing, setEditing] = useState<Entry>();
  const [sorting, setSorting] = useState<SortingState>();
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>();
  const [columnOrder, setColumnOrder] = useState<string[]>();
  const [viewStatus, setViewStatus] = useState("");
  const opener = useRef<{ id?: string } | undefined>(undefined);
  const settings = useLoad<Collection>("/settings");
  const view = rows(settings.data).find(({ data }) => data.kind === "table_view" && data.route === module);
  const savedViewId = view?.id;
  const savedViewVersion = view?.version;

  const currentSorting = sorting ?? array<SortingState[number]>(view?.data.sorting);
  const currentVisibility = columnVisibility ?? object(view?.data.columns) as VisibilityState;
  const currentOrder = columnOrder ?? array<string>(view?.data.columnOrder);
  const latest = remote.data?.id === entity ? remote.data : rows(response.data).find((entry) => entry.id === entity);
  const active = editing?.id === entity && (!latest || editing.version > latest.version) ? editing : latest;
  const extras = useMemo(() => Object.fromEntries([...filters.entries()].filter(([key]) => key !== "id" && key !== "new")), [filters]);
  function open(id: string) {
    opener.current = { id };
    router.push(href("/" + module, { ...extras, id }), { scroll: false });
  }
  function create() {
    opener.current = {};
    router.push(href("/" + module, { ...extras, new: "1" }), { scroll: false });
  }
  function focusOrigin() {
    const target = opener.current?.id;
    return document.querySelector<HTMLElement>(target ? `[data-entry-trigger="${CSS.escape(target)}"]` : "[data-create-trigger]");
  }
  function close() {
    if (document.querySelector('.dialog [data-unsaved="true"]') && !window.confirm("Der er ugemte ændringer. Luk alligevel?")) return;
    router.replace(href("/" + module, extras), { scroll: false });
  }
  function saved(value: Entry) {
    setEditing(value);
    response.reload();
    remote.reload();
    if (creating || value.id !== entity) router.replace(href("/" + module, { ...extras, id: value.id }), { scroll: false });
  }
  async function saveView() {
    try {
      const body = { kind: "table_view", name: "Tabelvisning · " + props.title, route: module, columns: currentVisibility, columnOrder: currentOrder, sorting: currentSorting, filters: scope };
      await request(savedViewId ? "/settings/" + savedViewId : "/settings", { method: savedViewId ? "PATCH" : "POST", body: savedViewId ? { ...body, version: savedViewVersion } : body });
      setViewStatus("Tabelvisningen er gemt.");
      settings.reload();
    } catch (error) {
      setViewStatus(error instanceof Error ? error.message : "Tabelvisningen kunne ikke gemmes.");
    }
  }
  const label = props.addLabel ?? ("Opret " + singular);
  const columns: ColumnDef<Entry, unknown>[] = [
    { id: "title", accessorFn: title, header: "Navn", enableHiding: false, cell: ({ row }) =>
      <button className="text-button" data-entry-trigger={row.original.id} onClick={(event) => { event.stopPropagation(); open(row.original.id); }}>{title(row.original)}</button> },
    ...(props.columns ?? []).map((column): ColumnDef<Entry, unknown> => ({
      id: column.name, accessorFn: (entry) => entry.data[column.name], header: column.label,
      cell: ({ row }) => column.render?.(row.original, refresh) ?? displayPrimitive(row.original.data[column.name], column.name),
    })),
  ];
  const list = rows(response.data).filter((entry) => (archived ? Boolean(entry.archivedAt) : !entry.archivedAt) && (props.filterRows?.(entry) ?? true));
  return <>
    <PageHeader title={props.title} description={props.description} action={!props.hideCreate && <button className="button primary" data-create-trigger onClick={create}><Plus size={16} aria-hidden />{label}</button>} />
    <div className="content-stack">
      {props.before}
      <Card title={props.tableTitle ?? "Registreringer"} action={<div className="button-row">
        {props.toolbar}
        <button className="button small" aria-pressed={archived} onClick={() => setArchived(!archived)}>{archived ? "Vis aktive" : "Vis arkiv"}</button>
      </div>}>
        {response.loading && !response.data ? <Loading /> : response.error ? <Fault error={response.error} retry={response.reload} /> : list.length ? <>
          <DataTable data={list} columns={columns} caption={props.tableTitle ?? props.title} onRow={(entry) => open(entry.id)}
            columnVisibility={currentVisibility} onColumnVisibility={setColumnVisibility} sortingState={currentSorting} onSortingState={setSorting}
            columnOrder={currentOrder} onColumnOrder={setColumnOrder} />
          <div className="view-footer"><span>{list.length} {list.length === 1 ? "registrering" : "registreringer"}</span><button className="text-button" onClick={saveView}>Gem tabelvisning</button>
            {viewStatus && <span role="status">{viewStatus}</span>}</div>
        </> : <Empty title={archived ? "Arkivet er tomt" : "Ingen registreringer endnu"}
          action={!archived && !props.hideCreate ? <button className="button small" onClick={create}>{label}</button> : undefined}>
          {archived ? "Arkiverede registreringer kan hentes frem igen." : props.hideCreate ? null : "Opret en registrering for at komme i gang."}
        </Empty>}
      </Card>
      {props.after}
    </div>
    <Drawer open={creating || Boolean(entity)} onOpenChange={(show) => { if (!show) close(); }} title={active ? title(active) : creating ? label : "Registrering"}
      description={active ? `Version ${active.version} · Opdateret ${dateText(active.updatedAt)}` : undefined} focusTarget={focusOrigin}>
      {creating ? (props.createEditor?.(saved) ?? <RecordEditor route={route} fields={fields} initial={props.initial} customKind={props.customKind} transform={props.transform} onSaved={saved} />)
        : active ? <div className="entry-editor" key={active.id}>
          {props.details?.(active, refresh)}
          {active.archivedAt ? <div className="status-row"><Status value="archived" /><span className="muted">{dateText(active.archivedAt)}</span></div>
            : <details className="disclosure" open={!props.details}><summary>Redigér {singular}</summary><RecordEditor route={route} entry={active} fields={fields} customKind={props.customKind} transform={props.transform} onSaved={saved} /></details>}
          <RecordHistory route={route} entry={active} onChange={saved} />
        </div> : remote.error ? <Fault error={remote.error} retry={remote.reload} /> : <Loading />}
    </Drawer>
  </>;
}

export function RecordHistory({ route, entry, onChange }: { route: string; entry: Entry; onChange: (entry: Entry) => void }) {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<Error>();
  const history = useLoad<Data>(open ? route + "/" + entry.id + "/history" : null);
  async function change(verb: string, restoreVersion?: number) {
    setRunning(true);
    setError(undefined);
    try {
      const response = await request<Entry>(route + "/" + entry.id + "/" + verb, { method: "POST", body: { version: entry.version, restoreVersion } });
      onChange(response.data);
      history.reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Ændringen mislykkedes."));
    } finally {
      setRunning(false);
    }
  }
  const versions = array<Data>(object(history.data).items ?? object(history.data).history ?? history.data);
  return <>
    <div className="button-row">
      {entry.archivedAt
        ? <button className="button small" disabled={running} onClick={() => change("restore")}><RotateCcw size={14} aria-hidden />Gendan</button>
        : <button className="button small" disabled={running} onClick={() => change("archive")}><Archive size={14} aria-hidden />Arkivér</button>}
      <button className="button small" disabled={running} onClick={() => change("duplicate")}><Copy size={14} aria-hidden />Duplikér</button>
      <button className="button small" aria-expanded={open} onClick={() => setOpen(!open)}><FileClock size={14} aria-hidden />Historik</button>
    </div>
    {error && <Fault error={error} />}
    {open && <div className="content-stack">{history.loading ? <Loading /> : history.error ? <Fault error={history.error} retry={history.reload} />
      : versions.length ? versions.map((value, index) => <details key={string(value.version, String(index))} className="disclosure">
        <summary>Version {string(value.version, String(index + 1))} · {dateText(value.updatedAt ?? value.createdAt ?? value.at)}</summary>
        <Details data={value.data ?? value} />
        {Number(value.version) < entry.version && <button className="button small" disabled={running} onClick={() => change("restore", Number(value.version))}>Gendan denne version</button>}
      </details>) : <p className="muted">Ingen tidligere versioner.</p>}</div>}
  </>;
}

export function EntryLink({ path, entry, children }: { path: string; entry: Entry; children?: ReactNode }) {
  const { href } = useWorkspace();
  return <Link className="text-button" href={href(path, { id: entry.id })}>{children ?? title(entry)}</Link>;
}
