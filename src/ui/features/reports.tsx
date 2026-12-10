"use client";

import Link from "next/link";
import { ArrowRight, BookOpen, Download, FileText, Plus, Send, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { isRetiredReport, isRetiredWorkspace } from "../../domain/workspace-visibility";
import { array, dateText, object, request, rows, scoped, string, title, useLoad, type Collection, type Data, type Entry } from "../api";
import { Card, Definition, Details, Drawer, Empty, Fault, Loading, PageHeader, Status } from "../primitives";
import { EntryLink, options } from "../records";
import { OperationResult, useOperation } from "../operations";
import { useWorkspace } from "../workspace";

const prompts = [
  "Hvad skal jeg se på i dag?",
  "Hvor bruger jeg mere end planlagt?",
  "Hvilke sider skal jeg tjekke snart?",
];
const answerGroups = [
  ["observations", "Observationer"], ["explanations", "Mulige forklaringer"], ["actions", "Foreslåede handlinger"], ["limitations", "Begrænsninger"],
];

export function Assistant() {
  const { scope, href, filters } = useWorkspace();
  const [question, setQuestion] = useState("");
  const [evidence, setEvidence] = useState<Data>();
  const [saveError, setSaveError] = useState<Error>();
  const [saved, setSaved] = useState<Entry>();
  const [saving, setSaving] = useState(false);
  const answer = useOperation();
  const savedId = filters.get("id");
  const prior = useLoad<Entry>(savedId ? "/assistant/" + encodeURIComponent(savedId) : null);
  const storedAnswers = useLoad<Collection>("/assistant");
  const remote = object(prior.data?.data.answer ?? prior.data?.data);
  const value = answer.result === undefined ? remote : object(answer.result);
  const references = array<Data>(value.evidence).filter(({ href }) => !isRetiredWorkspace(href));
  const proposal = object(value.proposal);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!question.trim()) return;
    setSaved(undefined);
    setSaveError(undefined);
    await answer.run("Finder evidens", "/assistant/query", { question, ...scope });
    storedAnswers.reload();
  }
  async function createAction() {
    setSaving(true);
    setSaveError(undefined);
    try {
      const evidenceIds = array<string>(proposal.evidence);
      const linked = references.filter(({ id }) => evidenceIds.includes(string(id))).map(({ id, label, summary, href, source }) => ({ id, label, summary, href, source }));
      const { data } = await request<Entry>("/actions", { method: "POST", body: {
        title: string(proposal.title, "Opfølgning på foreslået handling"), description: string(proposal.description), status: "new",
        origin: "assistant", evidence: linked, ...(value.answerId ? { answerId: value.answerId } : {}),
      } });
      setSaved(data);
    } catch (caught) {
      setSaveError(caught instanceof Error ? caught : new Error("Handlingen kunne ikke gemmes."));
    } finally {
      setSaving(false);
    }
  }
  return <>
    <PageHeader title="AI-assistent" description="Stil et spørgsmål om den valgte periode, og se hvilke tal og kilder svaret bygger på."
      action={<Link className="button" href={href("/settings", { section: "ai" })}>Assistentindstillinger</Link>} />
    <div className="content-stack">
      <Card title="Hvad vil du undersøge?" subtitle="Svaret bygger på den periode og de filtre, du har valgt.">
        <form className="form" onSubmit={submit}>
          <label className="field"><span>Dit spørgsmål</span><textarea rows={3} value={question} onChange={(event) => setQuestion(event.target.value)} required maxLength={4000} placeholder="Skriv et spørgsmål om en beslutning, kampagne, frist eller måling." /></label>
          <div className="button-row">{prompts.map((prompt) => <button type="button" className="button small" key={prompt} onClick={() => setQuestion(prompt)}>{prompt}</button>)}</div>
          <div className="form-footer"><button className="button primary" disabled={answer.busy || !question.trim()}><Send size={15} aria-hidden />Stil spørgsmål</button></div>
        </form>
      </Card>
      {answer.busy && <Loading>Finder relevant evidens…</Loading>}
      {answer.error && <Fault error={answer.error} retry={answer.retry} />}
      {prior.error && !answer.result && <Fault error={prior.error} retry={prior.reload} />}
      {Object.keys(value).length > 0 && <Card title="Svar med evidens" action={<Status value={value.provider === "none" ? "configured" : "ok"} label={
        value.provider === "none" ? "Regelbaseret svar" : string(value.provider) + (value.model ? " · " + string(value.model) : "")
      } />}>
        <div className="content-stack">
          {value.provider === "none" && <p className="notice info"><Sparkles size={16} aria-hidden />Regler og appens data besvarer spørgsmålet. Modeladgang konfigureres i indstillinger.</p>}
          {answerGroups.map(([key, label]) => {
            const items = array<Data>(value[key]);
            return items.length > 0 && <section className="answer-group" key={key}><h3>{label}</h3><ul>{items.map((item, index) => <li key={index}>
              <p>{string(item.text ?? item)}</p>
              <div className="button-row">{array<string>(item.evidenceIds).flatMap((id) => {
                const reference = references.find((candidate) => candidate.id === id);
                return reference ? [<button key={id} className="button small evidence-button" onClick={() => setEvidence(reference)}><BookOpen size={14} aria-hidden />{string(reference.label, "Datagrundlag")}</button>] : [];
              })}</div>
            </li>)}</ul></section>;
          })}
          {value.usage ? <details className="disclosure"><summary>AI-forbrug</summary><Details data={value.usage} /></details> : null}
          {Object.keys(proposal).length > 0 && <div className="button-row"><button className="button primary" disabled={saving || Boolean(saved)} onClick={createAction}><Plus size={15} aria-hidden />Opret lokal handlingskladde</button>
            {saved && <Link className="button" href={href("/actions", { id: saved.id })}>Åbn gemt kladde<ArrowRight size={14} aria-hidden /></Link>}</div>}
          {saveError && <Fault error={saveError} />}
        </div>
      </Card>}
      {rows(storedAnswers.data).length > 0 && <Card title="Gemte svar">
        <ul className="preview-list">{rows(storedAnswers.data).map((entry) => <li key={entry.id}><EntryLink path="/assistant" entry={entry} /><span>{dateText(entry.createdAt)}</span></li>)}</ul>
      </Card>}
    </div>
    <Drawer open={Boolean(evidence)} onOpenChange={(open) => { if (!open) setEvidence(undefined); }} title={string(evidence?.label, "Evidens")}>
      {evidence && <div className="content-stack"><p>{string(evidence.summary)}</p><Definition values={[{ label: "Kilde", value: string(evidence.source) }]} />
        {typeof evidence.href === "string" && /^\/(?!\/)/.test(evidence.href) &&
          <Link className="button primary" href={evidence.href}>Åbn datagrundlag<ArrowRight size={15} aria-hidden /></Link>}
      </div>}
    </Drawer>
  </>;
}

const templates = options(
  ["weekly", "Personligt ugeoverblik"], ["budget", "Budgetgennemgang"], ["campaign", "Kampagnegennemgang"], ["seo", "SEO-status"],
);
export function Reports() {
  const { scope, href, filters } = useWorkspace();
  const router = useRouter();
  const reportList = useLoad<Collection>("/reports");
  const availableReports = rows(reportList.data).filter(({ data }) => !isRetiredReport(data));
  const reportId = filters.get("id");
  const selected = useLoad<Entry>(reportId ? "/reports/" + encodeURIComponent(reportId) : null);
  const templateId = filters.get("template");
  const oldTemplateLink = templateId === "journey";
  const [template, setTemplate] = useState(templates.find(({ value }) => value === templateId)?.value ?? "weekly");
  const [name, setName] = useState("");
  const action = useOperation();
  const selectedReport = selected.data ?? (object(action.result).id ? action.result as Entry : undefined);
  const record = selectedReport && !isRetiredReport(selectedReport.data) ? selectedReport : undefined;
  const contents = object(record?.data.contents ?? record?.data.report);
  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = await action.run("Genererer rapport", "/reports/generate", { ...scope, template, title: name.trim() || undefined,
      objectId: oldTemplateLink ? undefined : filters.get("objectId") ?? undefined });
    const id = string(object(result).id);
    if (id) router.replace(href("/reports", { id }));
    reportList.reload();
  }
  return <>
    <PageHeader title="Rapporter" description="Gem et beslutningsgrundlag med måledefinitioner og kilder i et fast datasnapshot." />
    <div className="content-stack">
      {oldTemplateLink && <p className="notice">Åbn en eksisterende gæsterejserapport under Gemte rapporter.</p>}
      <div className="panel-grid">
        <Card title="Generér rapport" subtitle="Periode og aktive filtre gemmes med rapporten.">
          <form className="form" onSubmit={generate}>
            <label className="field"><span>Rapportskabelon</span><select value={template} onChange={(event) => setTemplate(event.target.value)}>{templates.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label className="field"><span>Rapporttitel</span><input value={name} onChange={(event) => setName(event.target.value)} maxLength={240} placeholder="Brug skabelonens titel" /></label>
            <div><button className="button primary" disabled={action.busy}><FileText size={15} aria-hidden />Generér og gem</button></div>
          </form>
        </Card>
        <Card title="Gemte rapporter">
          {reportList.loading && !reportList.data ? <Loading /> : reportList.error ? <Fault error={reportList.error} retry={reportList.reload} /> : availableReports.length ? <ul className="preview-list">
            {availableReports.map((entry) => <li key={entry.id}><FileText size={15} aria-hidden /><EntryLink path="/reports" entry={entry} /><span>{dateText(entry.createdAt)}</span></li>)}
          </ul> : <Empty title="Ingen gemte rapporter" />}
        </Card>
      </div>
      {(action.busy || action.jobId || action.error) && <OperationResult operation={action} render={() => null} />}
      {selected.error && <Fault error={selected.error} retry={selected.reload} />}
      {record && <Card title={title(record)} action={<div className="button-row">{options(["pdf", "PDF"], ["xlsx", "Excel"], ["md", "Markdown"]).map(({ value, label }) => <a
        key={value} className="button small" href={scoped("/api/v1/reports/" + record.id + "/download", {}, { format: value })} download><Download size={15} aria-hidden />{label}</a>)}</div>}>
        <ReportContents contents={contents} />
      </Card>}
    </div>
  </>;
}

function ReportContents({ contents }: { contents: Data }) {
  const detail = object(contents.scope ?? contents.period);
  const sections = array<Data>(contents.sections ?? contents.tables);
  return <div className="content-stack">
    <Definition values={[
      { label: "Låst periode", value: dateText(detail.from ?? contents.from) + " – " + dateText(detail.to ?? contents.to) },
      { label: "Genereret", value: dateText(contents.createdAt ?? contents.asOf ?? contents.generatedAt) },
    ]} />
    {sections.map((section, index) => <section className="report-section content-stack" key={index}>
      <h3>{string(section.title ?? section.heading, "Rapportafsnit")}</h3>
      {section.text ? <p className="text-block">{string(section.text)}</p> : null}
      {section.rows ? <ReportTable section={section} /> : null}
    </section>)}
    <details className="disclosure"><summary>Kilder, definitioner og datamangler</summary><Details data={{
      sources: contents.sources, definitions: contents.definitions, limitations: contents.limitations, scope: contents.scope,
    }} /></details>
  </div>;
}
function ReportTable({ section }: { section: Data }) {
  const columns = array<string>(section.columns);
  const rows = array<Data | string[]>(section.rows);
  if (!columns.length) return <Details data={rows} />;
  return <div className="table-scroll" role="region" tabIndex={0} aria-label={string(section.title, "Rapporttabel")}><table>
    <caption className="visually-hidden">{string(section.title, "Rapporttabel")}</caption>
    <thead><tr>{columns.map((column) => <th scope="col" key={column}>{column}</th>)}</tr></thead>
    <tbody>{rows.map((entry, index) => <tr key={index}>{columns.map((column, position) => <td key={column}>{string(Array.isArray(entry) ? entry[position] : entry[column], "—")}</td>)}</tr>)}</tbody>
  </table></div>;
}
