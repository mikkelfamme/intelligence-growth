"use client";

import Link from "next/link";
import { Check, Play } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { array, dateText, object, request, string, type Data, type Entry } from "../api";
import { OperationResult, useOperation } from "../operations";
import { Definition, Details, Fault, Status } from "../primitives";
import { options, RecordModule, type InputField } from "../records";
import { useUnsaved, useWorkspace } from "../workspace";

const seoChannels = options(["ads", "Google Ads Search/PMax"], ["organic", "Organisk SEO"], ["landing", "Generel landingsside"], ["combined", "Samlet SEO og AI"], ["llm", "LLM-livesøgning"]);
const seoFields: InputField[] = [
  { name: "name", label: "Side eller kampagne", required: true, full: true },
  { name: "url", label: "Sidens URL", type: "url", required: true, full: true },
  { name: "campaignStart", label: "Kampagnestart", type: "date", required: true }, { name: "eventDate", label: "Eventdato", type: "date" },
  { name: "plannedDate", label: "Planlagt publicering", type: "date" }, { name: "publishedDate", label: "Faktisk publiceringsdato", type: "date" },
  { name: "verified", label: "Publicering verificeret", type: "checkbox" },
  { name: "channels", label: "Planlægningskanaler", type: "multi", choices: seoChannels, default: ["organic"] },
  { name: "language", label: "Sprog", type: "select", choices: options(["da", "Dansk"], ["en", "Engelsk"], ["de", "Tysk"], ["sv", "Svensk"]) },
  { name: "product", label: "Produkt" }, { name: "searchNeed", label: "Primært søgebehov" },
  { name: "pageType", label: "Sidetype", type: "select", choices: options(["new", "Ny side"], ["update", "Opdateret side"]) },
  { name: "contentStatus", label: "Indholdsstatus", type: "select", choices: options(["draft", "Kladde"], ["review", "Gennemgås"], ["ready", "Klar"]) },
  { name: "chosenLeadDays", label: "Valgte bufferdage", type: "json", help: 'Eksempel {"organic":35}. De interne regler fremgår af fristoversigten.' },
];

export function SeoPublicationArchive() {
  const { href } = useWorkspace();
  return <RecordModule route="/seo/plans" title="Tidligere publiceringsplaner" singular="sideplan" description="Åbn dine gemte sideplaner og se deres datoer."
    fields={seoFields} customKind="seo_plan" tableTitle="Sideplaner" hideCreate
    toolbar={<Link className="button small" href={href("/seo")}>Tilbage til SEO-kalender</Link>}
    columns={[
      { name: "campaignStart", label: "Kampagnestart", render: ({ data }) => dateText(data.campaignStart) },
      { name: "plannedDate", label: "Planlagt publiceret", render: ({ data }) => dateText(data.plannedDate) },
      { name: "publishedDate", label: "Faktisk publiceret", render: ({ data }) => dateText(data.publishedDate) },
    ]} details={(entry, refresh) => <SeoDetails entry={entry} refresh={refresh} />} />;
}

function SeoDetails({ entry, refresh }: { entry: Entry; refresh: () => void }) {
  const operation = useOperation();
  const automatic = useOperation();
  const data = entry.data;
  const [draft, setDraft] = useState<{ version: number; start: string; planned: string }>();
  const savedStart = string(data.campaignStart);
  const savedPlanned = string(data.plannedDate);
  const start = draft?.version === entry.version ? draft.start : savedStart;
  const planned = draft?.version === entry.version ? draft.planned : savedPlanned;
  const [message, setMessage] = useState("");
  const [error, setError] = useState<Error>();
  const calcRoute = "/seo/plans/" + entry.id + "/calculate";
  const hasChanged = start !== string(data.campaignStart) || planned !== string(data.plannedDate);
  useUnsaved(hasChanged);
  const technology = object(data.latestCheck);
  const inspection = object(data.latestInspection);
  const rendering = object(data.latestRender);
  const insight = object(object(inspection.inspectionResult).indexStatusResult);
  useEffect(() => { if (operation.status === "succeeded") refresh(); }, [operation.status, refresh]);

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    await automatic.run("Beregner frister", calcRoute, { campaignStart: string(values.get("campaignStart")), plannedDate: string(values.get("plannedDate")) || null, preview: hasChanged });
  }
  async function save() {
    setMessage("");
    setError(undefined);
    try {
      await request<Entry>("/seo/plans/" + entry.id, { method: "PATCH", body: { version: entry.version, campaignStart: start, plannedDate: planned || null } });
      setMessage("Datoerne er gemt.");
      refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Datoerne kunne ikke gemmes."));
    }
  }
  return <div className="content-stack" data-unsaved={hasChanged}>
    <Definition values={[
      { label: "Publiceret", value: data.verified ? dateText(data.publishedDate) : "Afventer verificering" },
      { label: "Teknisk læsbarhed", value: technology.httpStatus ? "HTTP " + string(technology.httpStatus) : technology.status ? "HTTP " + string(technology.status) : "Afventer kontrol" },
      { label: "Renderet kontrol", value: rendering.observedAt ? "Kontrolleret " + dateText(rendering.observedAt) : "Afventer kontrol" },
      { label: "Indeksering", value: string(insight.coverageState ?? insight.verdict, "Afventer inspektion") },
    ]} />
    <form className="form" onSubmit={preview}>
      <div className="form-grid"><label className="field"><span>Kampagnestart</span><input name="campaignStart" type="date" value={start} onChange={(event) => { setMessage(""); automatic.reset(); setDraft({ version: entry.version, start: event.target.value, planned }); }} required /></label>
        <label className="field"><span>Planlagt publicering</span><input name="plannedDate" type="date" value={planned} onChange={(event) => { setMessage(""); automatic.reset(); setDraft({ version: entry.version, start, planned: event.target.value }); }} /></label></div>
      <div className="button-row"><button className="button primary" disabled={automatic.busy}>{hasChanged ? "Forhåndsvis ændrede frister" : "Beregn frister"}</button>
        <button type="button" className="button" onClick={save} disabled={!hasChanged || !automatic.result || Boolean(message)}><Check size={15} aria-hidden />Gem datoer</button></div>
    </form>
    <OperationResult operation={automatic} render={(value) => <Deadlines value={value} />} />
    {error && <Fault error={error} />}
    {message && <p className="notice success" role="status">{message}</p>}
    <div className="button-row">
      <button className="button" disabled={operation.busy} onClick={() => operation.run("Kontrollerer siden", "/seo/pages/" + entry.id + "/check", { url: data.url })}><Play size={14} aria-hidden />Teknisk kontrol</button>
      <button className="button" disabled={operation.busy} onClick={() => operation.run("Henter indekseringsstatus", "/seo/pages/" + entry.id + "/check", { url: data.url, inspection: true })}>URL-inspektion</button>
      <button className="button" disabled={operation.busy} onClick={() => operation.run("Kontrollerer renderet side", "/seo/pages/" + entry.id + "/check", { step: "rendered" })}>Renderet kontrol</button>
      <button className="button" disabled={operation.busy} onClick={() => operation.run("Henter PageSpeed", "/seo/pages/" + entry.id + "/check", { step: "pagespeed" })}>PageSpeed</button>
    </div>
    <OperationResult operation={operation} />
  </div>;
}

function Deadlines({ value }: { value: Data }) {
  const after = object(value.after);
  const result = Object.keys(after).length ? after : value;
  const channels = array<Data>(result.channels ?? result.deadlines ?? result.results ?? result.rules);
  if (!channels.length) return <Details data={value} />;
  return <div className="content-stack">
    {channels.map((entry, index) => <div className="deadline-result" key={string(entry.channel ?? entry.id, String(index))}>
      <header><strong>{seoChannels.find((channel) => channel.value === (entry.channel ?? entry.id))?.label ?? string(entry.channel ?? entry.label ?? entry.name, "Frister")}</strong><Status value={entry.plannedStatus ?? entry.status} /></header>
      <Definition values={[
        { label: "Planlægningsmål", value: dateText(entry.target ?? entry.targetDate ?? entry.planTarget ?? entry.planningTarget) },
        { label: "Anbefalet vindue", value: dateText(entry.recommendedStart ?? entry.windowStart ?? entry.recommendedWindowStart) + " – " + dateText(entry.recommendedEnd ?? entry.windowEnd ?? entry.recommendedWindowEnd) },
        { label: "Minimumsfrist", value: entry.minimum ?? entry.minimumDate ?? entry.minimumDeadline ? dateText(entry.minimum ?? entry.minimumDate ?? entry.minimumDeadline) : "Mangler intern regel" },
      ]} />
    </div>)}
    {result.actualStatus === "critical" && <p className="notice attention" role="status">Kampagnen er startet, og publiceringen afventer verificering.</p>}
    <p className="muted">Fristerne bruges til planlægning. Indeksering følger en særskilt kontrol.</p>
    <details className="disclosure"><summary>Samlet frist og regelversion</summary><Details data={value} /></details>
  </div>;
}
