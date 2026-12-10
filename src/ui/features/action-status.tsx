"use client";

import { Check } from "lucide-react";
import { useState } from "react";
import { ApiError, localDate, number, object, request, string, title, type Entry } from "../api";
import { Status } from "../primitives";
import styles from "./cockpit.module.css";

const statusLabels = {
  new: "Ny",
  investigating: "Undersøges",
  decided: "Besluttet",
  planned: "Planlagt",
  done: "Udført",
  awaiting_followup: "Afventer opfølgning",
  closed: "Afsluttet",
  rejected: "Afvist",
};
export const actionStatusChoices = Object.entries(statusLabels).map(([value, label]) => ({ value, label }));

export function isUrgentAction(entry: Entry, asOf: string) {
  const { data } = entry;
  const priority = string(data.priority).toLocaleLowerCase("da-DK");
  const deadline = string(data.dueDate);
  const today = localDate(asOf ? new Date(asOf) : undefined);
  return data.severity === "critical" || ["critical", "high", "høj", "1"].includes(priority)
    || (number(object(data.components).urgency) ?? 0) >= 4 || Boolean(deadline && deadline <= today);
}

type Attempt = { version: number; status: string; key: string };

export function ActionStatusControl({ entry, refresh, onSaved }: {
  entry: Entry; refresh: () => void; onSaved?: (entry: Entry) => void;
}) {
  const [saved, setSaved] = useState<Entry>();
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<{ error: Error; attempt: Attempt }>();
  const current = saved?.id === entry.id && saved.version > entry.version ? saved : entry;
  const rawStatus = string(current.data.status ?? current.data.state, "new").toLocaleLowerCase("da-DK");
  const status = actionStatusChoices.find(({ value, label }) => value === rawStatus || label.toLocaleLowerCase("da-DK") === rawStatus)?.value ?? "";
  const name = title(entry);

  async function change(next: string) {
    if (pending || status === next) return;
    const attempt = failure?.attempt.version === current.version && failure.attempt.status === next ? failure.attempt
      : { version: current.version, status: next, key: crypto.randomUUID() };
    setPending(true);
    setFailure(undefined);
    try {
      const { data } = await request<Entry>("/actions/" + entry.id, {
        method: "PATCH", body: { version: attempt.version, status: attempt.status }, key: attempt.key,
      });
      setSaved(data);
      onSaved?.(data);
      refresh();
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error("Status kunne ikke gemmes.");
      setFailure({ error, attempt });
      if (error instanceof ApiError && error.status === 409) refresh();
    } finally {
      setPending(false);
    }
  }

  if (entry.archivedAt) return <Status value="archived" />;

  return <div className={styles.statusControl} aria-busy={pending} onClick={(event) => event.stopPropagation()}>
    <div className={styles.statusButtons}>
      <select aria-label={"Status for " + name} disabled={pending} value={status} onChange={(event) => void change(event.target.value)}>
        {!status && <option value="" disabled>Ukendt status</option>}
        {actionStatusChoices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
      </select>
      {status !== "closed" && status !== "rejected" && <button className="button small" type="button" disabled={pending}
        onClick={() => void change("closed")} aria-label={"Markér " + name + " som færdig"}><Check size={14} aria-hidden />Færdig</button>}
    </div>
    <span className="visually-hidden" role="status">{pending ? "Gemmer status." : saved && !failure ? "Status er gemt." : ""}</span>
    {failure && <small className={styles.statusError} role="alert">{failure.error.message}
      {failure.error instanceof ApiError && failure.error.retryable && failure.attempt.version === current.version &&
        <button type="button" className="text-button" onClick={() => void change(failure.attempt.status)}>Prøv igen</button>}
    </small>}
  </div>;
}
