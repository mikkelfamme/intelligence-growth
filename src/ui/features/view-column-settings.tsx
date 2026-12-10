"use client";

import { useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, Settings2 } from "lucide-react";
import { ApiError, array, request, rows, useLoad, type Collection, type Entry } from "../api";
import { Card, Drawer, Fault, Loading } from "../primitives";
import { useUnsaved } from "../workspace";
import styles from "./view-column-settings.module.css";

type Option = { id: string; label: string; description?: string };
type Props = {
  settingKind: string;
  title: string;
  description: string;
  options: readonly Option[];
  defaults: readonly string[];
  id?: string;
};

function chosenColumns(entry: Entry | undefined, options: readonly Option[], defaults: readonly string[]) {
  const allowed = new Set(options.map(option => option.id));
  const columns = [...new Set(array(entry?.data.columns).filter((value): value is string => typeof value === "string" && allowed.has(value)))];
  return columns.length ? columns : [...defaults];
}

export function useViewColumns(kind: string, options: readonly Option[], defaults: readonly string[]) {
  const response = useLoad<Collection>("/settings?kind=" + encodeURIComponent(kind));
  return chosenColumns(rows(response.data)[0], options, defaults);
}

export function ViewColumnSettings(props: Props) {
  const { settingKind, title, description, options, defaults, id } = props;
  const response = useLoad<Collection>("/settings?kind=" + encodeURIComponent(settingKind));
  const [written, setWritten] = useState<Entry>();
  const [open, setOpen] = useState(false);
  const entry = rows(response.data)[0];
  const current = written && (!entry || entry.version < written.version) ? written : entry;
  const selected = chosenColumns(current, options, defaults);
  const [saved, setSaved] = useState(false);
  return <div id={id}>
    <Card title={title} subtitle={description} action={<button type="button" className="button small" disabled={response.loading || Boolean(response.error)} onClick={() => {
      setSaved(false);
      setOpen(true);
    }}><Settings2 size={15} aria-hidden />Redigér kolonner</button>}>
      {response.error ? <Fault error={response.error} retry={response.reload} /> : response.loading && !current ? <Loading>Henter kolonner…</Loading>
        : <p className="muted">{selected.map(column => options.find(option => option.id === column)?.label).join(" · ")}</p>}
      {saved && <p role="status">Visningen er gemt.</p>}
    </Card>
    <Drawer open={open} onOpenChange={setOpen} title={title} description="Vælg kolonnerne, og brug pilene til at ændre deres rækkefølge.">
      {open && <ColumnForm key={current ? `${current.id}:${current.version}` : "new"} {...props} entry={current} initial={selected}
        onSaved={value => { setWritten(value); setSaved(true); setOpen(false); response.reload(); }}
        onRefresh={() => { setOpen(false); response.reload(); }} />}
    </Drawer>
  </div>;
}

function ColumnForm({ settingKind, title, options, defaults, entry, initial, onSaved, onRefresh }: Props & {
  entry?: Entry;
  initial: string[];
  onSaved: (entry: Entry) => void;
  onRefresh: () => void;
}) {
  const [columns, setColumns] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error>();
  const pendingWrite = useRef<{ payload: string; key: string } | null>(null);
  const dirty = columns.join("|") !== initial.join("|");
  useUnsaved(dirty);
  const order = [...columns, ...options.map(option => option.id).filter(column => !columns.includes(column))];

  function move(index: number, offset: number) {
    const next = [...columns];
    const destination = index + offset;
    [next[index], next[destination]] = [next[destination], next[index]];
    setColumns(next);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !dirty) return;
    setBusy(true);
    setError(undefined);
    const data = { kind: settingKind, name: title, columns };
    const body = entry ? { version: entry.version, data } : { data };
    const payload = JSON.stringify(body);
    if (pendingWrite.current?.payload !== payload) {
      pendingWrite.current = { payload, key: entry ? crypto.randomUUID() : `view-columns/${settingKind}/create` };
    }
    try {
      const { data: result } = await request<Entry>(entry ? `/settings/${entry.id}` : "/settings", {
        method: entry ? "PATCH" : "POST", key: pendingWrite.current.key, body,
      });
      onSaved(result);
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Kolonnerne kunne ikke gemmes."));
    } finally {
      setBusy(false);
    }
  }

  return <form className="form" onSubmit={save}>
    <ul className={styles.options}>
      {order.map(id => {
        const option = options.find(item => item.id === id)!;
        const index = columns.indexOf(id);
        const checked = index !== -1;
        return <li key={id} className={styles.option}>
          <label><input type="checkbox" checked={checked} disabled={busy || (checked && columns.length === 1)}
            onChange={() => setColumns(checked ? columns.filter(column => column !== id) : [...columns, id])} />
            <span>{option.label}{option.description && <small className="muted">{option.description}</small>}</span>
          </label>
          {checked && <div className={styles.arrows}>
            <button type="button" className="button small" aria-label={`Flyt ${option.label} op`} onClick={() => move(index, -1)} disabled={busy || index === 0}><ArrowUp size={15} aria-hidden /></button>
            <button type="button" className="button small" aria-label={`Flyt ${option.label} ned`} onClick={() => move(index, 1)} disabled={busy || index === columns.length - 1}><ArrowDown size={15} aria-hidden /></button>
          </div>}
        </li>;
      })}
    </ul>
    {error && <Fault error={error} />}
    {error instanceof ApiError && error.status === 409 && <button type="button" className="button" onClick={onRefresh}>Hent det nyeste valg</button>}
    <div className="button-row">
      <button type="submit" className="button primary" disabled={!dirty || busy}>{busy ? "Gemmer…" : "Gem visning"}</button>
      <button type="button" className="button" disabled={busy || columns.join("|") === defaults.join("|")} onClick={() => setColumns([...defaults])}>Gendan standard</button>
    </div>
  </form>;
}
