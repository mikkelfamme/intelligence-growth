"use client";

import Link from "next/link";
import { ArrowUpRight, Sparkles } from "lucide-react";
import { useState, type FormEvent } from "react";
import { budgetEconomicImpact, spendAssessmentMetrics } from "../../domain/budget";
import {
  array, dateText, money, object, string, useLoad, type Data, type Entry,
} from "../api";
import { Card, Definition, Details, EvidenceList, Fault, Loading, Status, statusLabel } from "../primitives";
import { options, RecordEditor, RecordModule, type InputField } from "../records";
import { OperationResult, useOperation } from "../operations";
import { useWorkspace } from "../workspace";
import { ChannelEconomy } from "./channel-economy";
import { externalMedia } from "../../domain/campaigns";
import { ActionStatusControl, actionStatusChoices, isUrgentAction } from "./action-status";

const actionFields: InputField[] = [
  { name: "title", label: "Titel", required: true, full: true },
  { name: "description", label: "Hvad skal du følge op på?", type: "textarea" },
  { name: "status", label: "Status", type: "select", required: true, default: "new", choices: actionStatusChoices },
  { name: "priority", label: "Prioritet", type: "select", choices: options(["high", "Høj"], ["normal", "Normal"], ["low", "Lav"], ["unknown", "Uafklaret"]), required: true, default: "normal" },
  { name: "dueDate", label: "Forfaldsdato", type: "date" },
  { name: "snoozedUntil", label: "Vis igen fra", type: "date" },
  { name: "recommendation", label: "Næste skridt", type: "textarea" },
  { name: "impact", label: "Forventet betydning", help: "Beløb, risiko, frist eller uafklaret." },
  { name: "effort", label: "Arbejdsindsats", advanced: true, type: "select", choices: options(["low", "Lav"], ["medium", "Mellem"], ["high", "Høj"]) },
  { name: "decision", label: "Beslutning", type: "textarea", advanced: true },
  { name: "note", label: "Notat", type: "textarea", advanced: true },
  { name: "followUpDays", label: "Opfølgning efter beslutning", type: "multi", advanced: true, choices: options(["14", "14 dage"], ["30", "30 dage"]) },
  { name: "outcome", label: "Resultat og læring", type: "textarea", advanced: true },
];

export function Actions() {
  const { scope, filters, asOf } = useWorkspace();
  const operation = useOperation();
  const audienceId = filters.get("audienceId");
  const audienceName = filters.get("audienceName");
  const source = filters.get("source");
  return <RecordModule route="/actions" title="Handlinger" singular="handling" description="Følg op på kampagner og andre opgaver. Skift status direkte i listen."
    tableTitle="Mine handlinger" fields={actionFields} customKind="action"
    initial={audienceId ? { title: audienceName ? `Gennemgå målgruppe: ${audienceName}` : "Gennemgå målgruppe til annoncer",
      description: "Vurder, om denne målgruppe skal undtages fra en konkret annoncekampagne." } : undefined}
    transform={(fields) => ({ ...fields, ...(fields.snoozedUntil ? { snoozedUntil: string(fields.snoozedUntil) + "T07:00:00Z" } : {}),
      followUpDays: array(fields.followUpDays).map(Number), ...(source ? { relatedId: source } : {}),
      ...(audienceId ? { objectId: audienceId, objectRoute: "/audiences" } : {}) })}
    columns={[
      { name: "status", label: "Status", render: (entry, refresh) => <ActionStatusControl key={entry.id} entry={entry} refresh={refresh} /> },
      { name: "priority", label: "Prioritet", render: (entry) => {
        if (["closed", "rejected", "afsluttet", "afvist"].includes(string(entry.data.status))) return "—";
        return isUrgentAction(entry, asOf) ? <Status value="critical" label="Haster" /> : <span className="muted">Kan vente</span>;
      } },
      { name: "dueDate", label: "Frist", render: ({ data }) => dateText(data.dueDate) },
      { name: "origin", label: "Oprindelse", render: ({ data }) => string(data.origin, "Manuel") },
    ]} toolbar={<button className="button small" disabled={operation.busy} onClick={() => operation.run("Ser efter opgaver", "/rules/recompute", scope)}><Sparkles size={14} aria-hidden />Find opgaver at følge op på</button>}
    before={<OperationResult operation={operation} />}
    details={(entry, refresh) => <ActionDetails entry={entry} refresh={refresh} />} />;
}

function ActionDetails({ entry, refresh }: { entry: Entry; refresh: () => void }) {
  const { href, scope, asOf } = useWorkspace();
  const decision = useOperation();
  const [selection, setSelection] = useState(string(entry.data.decision));
  const [rationale, setRationale] = useState(string(entry.data.rationale));
  const [expected, setExpected] = useState("");
  const [days, setDays] = useState([14, 30]);
  const data = entry.data;
  const target = string(data.objectRoute);
  const detailTarget = ["/budget", "/seo", "/audiences", "/funnel", "/campaigns", "/connections", "/journeys", "/actions"].includes(target) ? target : "";
  async function saveDecision(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = await decision.run("Gemmer beslutning", "/actions/" + entry.id + "/decision", {
      version: entry.version, selection, rationale, expected: expected || undefined, followUpDays: days, scope,
    });
    if (result) refresh();
  }
  return <div className="content-stack">
    <div className="status-row"><ActionStatusControl entry={entry} refresh={refresh} />
      {isUrgentAction(entry, asOf) && !["closed", "rejected", "afsluttet", "afvist"].includes(string(data.status)) && <Status value="critical" label="Haster" />}
      {data.dueDate ? <span className="muted">Frist {dateText(data.dueDate)}</span> : null}</div>
    {data.description || data.issue ? <p className="text-block">{string(data.description ?? data.issue)}</p> : null}
    {data.recommendation ? <div><h3>Det kan du gøre nu</h3><p>{string(data.recommendation)}</p></div> : null}
    <Definition values={[
      { label: "Prioritet", value: ({ high: "Høj", normal: "Normal", low: "Lav" } as Record<string, string>)[string(data.priority)] ?? statusLabel(data.priority) },
      { label: "Betydning", value: string(data.impact, "Uafklaret") },
      { label: "Indsats", value: string(data.effort, "Uafklaret") },
    ]} />
    {data.evidence !== undefined && <details className="disclosure"><summary>Tal og kilder bag opgaven</summary>
      {Array.isArray(data.evidence) ? <EvidenceList data={data.evidence} /> : <Details data={data.evidence} />}
    </details>}
    {data.components ? <details className="disclosure"><summary>Hvorfor denne prioritet?</summary><Details data={{ score: data.score, ...object(data.components), weights: data.weights, manualReason: data.manualReason }} /></details> : null}
    {data.decision ? <div><h3>Beslutning</h3><p className="text-block">{string(data.decision)}</p></div> : null}
    {data.outcome ? <div><h3>Opfølgningsresultat</h3><p className="text-block">{string(data.outcome)}</p></div> : null}
    {array<Data>(data.followUpDates).length > 0 && <Definition values={array<Data>(data.followUpDates).map((value) => ({
      label: "Opfølgning efter " + string(value.daysAfterDecision) + " dage", value: dateText(value.date),
    }))} />}
    {detailTarget && data.objectId ? <Link className="button" href={href(detailTarget, {
      id: string(data.objectId), kind: data.objectKind === "seo_check" ? "check" : undefined,
    })}>
      {detailTarget === "/budget" ? "Åbn budgetplanen" : detailTarget === "/campaigns" ? "Åbn kampagnen" :
        detailTarget === "/seo" ? "Åbn sidetjekket" : detailTarget === "/audiences" ? "Åbn målgruppen" : "Se mere"}<ArrowUpRight size={14} aria-hidden /></Link> : null}
    {!data.decisionId && <details className="disclosure"><summary>Registrér beslutning og opfølgning</summary>
      <form className="form" onSubmit={saveDecision}>
        <label className="field"><span>Valgt beslutning</span><input required maxLength={1000} value={selection} onChange={(event) => setSelection(event.target.value)} /></label>
        <label className="field"><span>Begrundelse</span><textarea required rows={3} maxLength={6000} value={rationale} onChange={(event) => setRationale(event.target.value)} /></label>
        <label className="field"><span>Hvad forventer du?</span><textarea rows={2} maxLength={2000} value={expected} onChange={(event) => setExpected(event.target.value)} /></label>
        <fieldset className="choice-list"><legend>Opret opfølgning</legend>
          {[14, 30].map((day) => <label key={day}><input type="checkbox" checked={days.includes(day)} onChange={(event) => setDays(event.target.checked ? [...days, day] : days.filter((value) => value !== day))} />Efter {day} dage</label>)}
        </fieldset>
        <div><button className="button primary" disabled={decision.busy}>Gem beslutning</button></div>
      </form>
    </details>}
    {data.decisionId ? <button className="button" disabled={decision.busy} onClick={() => decision.run("Henter opfølgning", "/actions/" + entry.id + "/follow-up", undefined, "GET")}>Sammenlign opfølgningsgrundlag</button> : null}
    <OperationResult operation={decision} render={(value, action) => action === "Gemmer beslutning"
      ? <p className="notice success" role="status">Beslutningen er gemt. Valgte opfølgningspunkter vises under Handlinger.</p>
      : <Details data={value} />} />
  </div>;
}

const budgetFields: InputField[] = [
  { name: "name", label: "Navn", required: true, full: true },
  { name: "budget", label: "Budget for perioden", type: "decimal", required: true, min: 0 },
  { name: "currency", label: "Valuta", type: "select", required: true, default: "DKK", choices: options(["DKK", "DKK"], ["USD", "USD"], ["EUR", "EUR"], ["SEK", "SEK"]) },
  { name: "from", label: "Fra", type: "date", required: true },
  { name: "to", label: "Til", type: "date", required: true },
  { name: "channel", label: "Kanal" }, { name: "product", label: "Produkt" },
  { name: "notes", label: "Notat", type: "textarea" },
  { name: "accountId", label: "Konto", advanced: true }, { name: "market", label: "Land", advanced: true },
  { name: "type", label: "Hvad dækker budgettet?", type: "select", advanced: true, choices: options(["media", "Annonceforbrug"], ["production", "Produktion"], ["agency", "Bureau"], ["offline", "Offline"], ["total", "Samlet ramme"]) },
  { name: "parentId", label: "Overordnet budget", advanced: true, help: "Id for det budget, som denne plan hører under." },
  { name: "weights", label: "Fordeling mellem datoer", type: "json", advanced: true, help: 'Brug 1 for en almindelig dag og 0 for en dag uden planlagt forbrug. F.eks. {"2027-02-01":1,"2027-02-02":0}.' },
  { name: "commitments", label: "Udgifter, der allerede er aftalt", type: "json", advanced: true, help: 'Angiv aftalte udgifter, der endnu mangler i de registrerede tal, f.eks. [{"amount":"500","includedInSpend":false}].' },
  { name: "minCompleteDays", label: "Antal dage før der vises et skøn", type: "number", min: 1, max: 365, advanced: true, default: 7 },
];

export function Budgets() {
  const { scope } = useWorkspace();
  return <RecordModule route="/budgets" title="Økonomi" singular="budgetplan" description="Se hvad du har brugt på dine kanaler, og justér det beløb, du planlægger at bruge."
    tableTitle="Budgetplaner" fields={budgetFields} initial={{ from: scope.from, to: scope.to }}
    filterRows={(entry) => !externalMedia(entry.data) || Boolean(entry.archivedAt)}
    columns={[
      { name: "budget", label: "Budget for perioden", render: ({ data }) => money(data.budget, string(data.currency, "DKK")) },
      { name: "channel", label: "Kanal" },
      { name: "from", label: "Fra", render: ({ data }) => dateText(data.from) },
      { name: "to", label: "Til", render: ({ data }) => dateText(data.to) },
    ]}
    before={<ChannelEconomy />}
    details={(entry, refresh) => <BudgetDetails entry={entry} refresh={refresh} />}
  />;
}

function BudgetDetails({ entry, refresh }: { entry: Entry; refresh: () => void }) {
  const forecast = useLoad<Data>(entry.archivedAt ? null : "/budgets/" + entry.id + "/forecast?revision=" + entry.version);
  const data = entry.data;
  const currency = string(data.currency, "DKK");
  return <div className="content-stack">
    <Definition values={[
      { label: "Budget for perioden", value: money(data.budget, currency) },
      { label: "Periode", value: dateText(data.from) + " – " + dateText(data.to) },
      { label: "Kanal", value: string(data.channel, "Alle") },
      { label: "Produkt", value: string(data.product, "Alle") },
    ]} />
    {forecast.error ? <Fault error={forecast.error} retry={forecast.reload} /> :
      forecast.data ? <Forecast value={forecast.data} currency={currency} /> : forecast.loading ? <Loading /> : null}
    {!entry.archivedAt && <details className="disclosure">
      <summary>Justér budgettet</summary>
      <p>Indtast den nye ramme for denne periode. Det ændrer din plan i appen.</p>
      <RecordEditor route="/budgets" entry={entry} fields={[{ name: "budget", label: "Budget for perioden", type: "decimal", min: 0, required: true }]}
        label="Gem nyt budget" onSaved={refresh} />
    </details>}
    <details className="disclosure">
      <summary>Gem en vurdering af dine udgifter</summary>
      <SpendAssessment entry={entry} refresh={refresh} />
    </details>
  </div>;
}

const spendAssessmentFields: InputField[] = [
  ...spendAssessmentMetrics.map(([name, label]): InputField => ({ name, label, type: "decimal" })),
  { name: "savingAssumptions", label: "Antagelser bag besparelsen", type: "textarea" },
  { name: "observedSpendEvidence", label: "Kilde til udgiftsændringen", type: "textarea" },
];

function SpendAssessment({ entry, refresh }: { entry: Entry; refresh: () => void }) {
  const impact = budgetEconomicImpact(entry.data);
  const currency = string(entry.data.currency, "DKK");
  const amount = (value: unknown) => value == null ? "Ukendt" : money(value, currency, 2);
  return <Card title="Forbrug og økonomisk effekt">
    <p className="muted">Angiv ændringer som måleperioden minus referenceperioden. Nettoeffekten er ændringen i dækningsbidrag fratrukket ændringen i marketingudgift.</p>
    <Definition values={[
      ...spendAssessmentMetrics.map(([key, label]) => ({ label, value: amount(impact[key]) })),
      { label: "Dokumenteret udgiftsbesparelse", value: amount(impact.documentedSaving) },
      { label: "Ændring i dækningsbidrag efter marketing", value: amount(impact.netContributionChange) },
    ]} />
    {impact.assumptions?.length || impact.observedEvidence ? <Definition values={[
      ...(impact.assumptions?.length ? [{ label: "Antagelser bag besparelsen", value: impact.assumptions.join(" · ") }] : []),
      ...(impact.observedEvidence ? [{ label: "Kilde til udgiftsændringen", value: impact.observedEvidence }] : []),
    ]} /> : null}
    {!entry.archivedAt && <details className="disclosure">
      <summary>Redigér vurdering af forbrug</summary>
      <RecordEditor route="/budgets" entry={entry} fields={spendAssessmentFields} label="Gem forbrugsvurdering" onSaved={refresh}
        transform={(values) => Object.fromEntries(spendAssessmentFields.map(({ name }) => [name, values[name] === "" ? null : values[name] ?? null]))} />
    </details>}
  </Card>;
}

function Forecast({ value, currency }: { value: Data; currency: string }) {
  const position = object(value.position);
  const remainder = value.disposableRemaining ?? value.remainingBudget;
  const hasAgreed = Number(value.outstandingCommitments) > 0;
  return <Card title="Budgetstatus">
    <p>{string(position.description)}</p>
    <Definition values={[
      { label: "Brugt til og med " + dateText(value.completeThrough, false), value: money(value.spend, currency, 2) },
      { label: "Planlagt til de samme dage", value: money(value.plannedToDate, currency, 2) },
      ...(position.difference ? [{ label: "Forskel", value: string(position.difference) }] : []),
      ...(hasAgreed ? [{ label: "Udgifter, der allerede er aftalt", value: money(value.outstandingCommitments, currency, 2) }] : []),
      { label: hasAgreed ? "Tilbage efter aftalte udgifter" : "Tilbage af budgettet", value: money(remainder, currency, 2) },
    ]} />
    {position.gap ? <p className="notice attention">Der mangler tal efter {dateText(value.completeThrough)}.</p> : null}
    {position.projection ? <div><h3>Skøn, hvis du fortsætter som hidtil</h3><p>{string(position.projection)}</p></div> : null}
    <div><h3>Det kan du gøre nu</h3><p>{string(position.recommendation)}</p></div>
    {position.hasUnevenDays && !position.gap && value.spend !== null ? <details className="disclosure">
      <summary>Se fordelingen mellem de resterende dage</summary>
      <Definition values={array<Data>(value.days).filter(day => day.elapsed === false && day.allowance != null).map(day => ({
        label: dateText(day.date), value: money(day.allowance, currency, 2),
      }))} />
    </details> : null}
  </Card>;
}
