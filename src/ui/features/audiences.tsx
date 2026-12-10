"use client";

import Link from "next/link";
import { ArrowRight, Download, GitBranch, Play, Plus, Save, Trash2, UsersRound } from "lucide-react";
import { useId, useState } from "react";
import { audienceSourceFor, klaviyoMembershipFixture, klaviyoSegment, klaviyoSegmentIdPattern } from "../../domain/audience-sources";
import type { AudienceRule } from "../../domain/audiences";
import { array, count, dateText, localDate, object, request, rows, string, title, useLoad, type Collection, type Data, type Entry } from "../api";
import { Card, Definition, Fault, Status } from "../primitives";
import { options, RecordEditor, RecordModule, type InputField } from "../records";
import { OperationResult, useOperation } from "../operations";
import { useUnsaved, useWorkspace } from "../workspace";

type Condition = Extract<AudienceRule, { op: "condition" }>;
type TicketField = Exclude<Condition["field"], "segment">;
type FieldType = "text" | "date" | "number" | "window" | "boolean";
const ticketFields: Record<TicketField, { label: string; type: FieldType; choices?: { value: string; label: string }[] }> = {
  recentDayTicket: { label: "Dagsbillet købt for nylig", type: "window" },
  validMembership: { label: "Gyldigt Årskort på datoen", type: "boolean" },
  membershipProduct: { label: "Gyldigt kortprodukt", type: "text" },
  product: { label: "Produkt i en ordre", type: "text", choices: options(["day_ticket", "Dagsbillet"], ["membership", "Årskort"], ["gift_card", "Gavekort"], ["b2b", "B2B"], ["event", "Arrangement"]) },
  orderStatus: { label: "Ordrestatus", type: "text", choices: options(["paid", "Betalt"], ["partial_refund", "Delvist refunderet"], ["refunded", "Refunderet"], ["cancelled", "Annulleret"], ["pending", "Afventer"]) },
  orderDate: { label: "Købsdato", type: "date" },
  refundState: { label: "Refunderingsstatus", type: "text", choices: options(["none", "Ingen"], ["partial", "Delvis"], ["full", "Fuld"]) },
  hasPlannedVisit: { label: "Kendt besøgsdato", type: "boolean" },
  plannedVisitDate: { label: "Planlagt besøgsdato", type: "date" },
  hasVerifiedVisit: { label: "Verificeret besøg", type: "boolean" },
  lastVisitDate: { label: "Seneste verificerede besøg", type: "date" },
  market: { label: "Land", type: "text", choices: options(["DK", "Danmark"], ["SE", "Sverige"], ["DE", "Tyskland"]) },
  geography: { label: "Registreret område", type: "text" },
  completedOrders: { label: "Antal gyldige ordrer", type: "number" },
  verifiedVisits: { label: "Antal verificerede besøgsdage", type: "number" },
  marketingConsent: { label: "Dokumenteret tilladelse til marketing", type: "boolean" },
  serviceConsent: { label: "Dokumenteret tilladelse til service", type: "boolean" },
};

const fieldLabels: Record<string, string> = { ...Object.fromEntries(Object.entries(ticketFields).map(([key, value]) => [key, value.label])), segment: "Medlemskab af Klaviyo-segment" };
const operatorLabels: Record<Condition["operator"], string> = {
  within_days: "Inden for kalenderdage", eq: "Er", neq: "Er forskellig fra", in: "Er en af",
  gte: "Mindst", lte: "Højst", before: "Før", after: "Efter", is_true: "Ja", is_false: "Nej",
};
const ruleKinds = options(["condition", "Én betingelse"], ["and", "Alle betingelser skal passe"], ["or", "Mindst én betingelse skal passe"], ["not", "Vend en betingelse om"]);
const recentDayTicket: Condition = { op: "condition", field: "recentDayTicket", operator: "within_days", value: 60 };
const activeMembership: Condition = { op: "condition", field: "validMembership", operator: "is_true" };
const presets = options(["day_ticket", "Dagsbillet købt de seneste 60 dage"], ["valid_membership", "Gyldigt Årskort på datoen"], ["klaviyo", "Årskort købt eller fornyet de seneste 300 dage · Klaviyo"], ["custom", "Byg din egen regel"]);
const sourceLabels = { tickets: "Billet- og kortdata", klaviyo: "Klaviyo-segment" };
const audienceFields: InputField[] = [
  { name: "name", label: "Navn", required: true, full: true, help: "Vælg et navn, der fortæller hvem der skal med." },
  { name: "description", label: "Hvad vil du bruge målgruppen til?", type: "textarea" },
  { name: "purpose", label: "Formål", type: "select", choices: options(["marketing", "Marketing"], ["service", "Service"]), required: true, default: "marketing", advanced: true },
  { name: "channel", label: "Kanal for tilladelseskontrol", type: "select", choices: options(["ads", "Annoncering"], ["email", "E-mail"], ["sms", "SMS"]), required: true, default: "ads", advanced: true },
  { name: "requireConsent", label: "Kontrollér dokumenteret tilladelse ved evaluering", type: "checkbox", default: true, advanced: true },
];

export function Audiences() {
  const { href, filters, asOf: workspaceTime } = useWorkspace();
  const overlap = useOperation();
  const cohorts = useOperation();
  const collection = useLoad<Collection>("/audiences");
  const entries = rows(collection.data).filter(({ archivedAt }) => !archivedAt);
  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [chosenDate, setChosenDate] = useState("");
  const asOf = chosenDate || localDate(workspaceTime ? new Date(workspaceTime) : undefined);

  return <RecordModule route="/audiences" singular="målgruppe" title="Målgrupper" description="Find de købere, der opfylder en regel, og se om der er grundlag for at bruge gruppen i en kampagne."
    tableTitle="Mine målgrupper" customKind="audience" fields={audienceFields}
    createEditor={(onSaved) => <AudienceCreate firstPreset={filters.get("grundlag") === "klaviyo" ? "klaviyo" : "day_ticket"} onSaved={onSaved} />}
    columns={[
      { name: "audienceSource", label: "Datagrundlag", render: ({ data }) => sourceLabels[audienceSourceFor(data.audienceSource, (data.rule ?? recentDayTicket) as AudienceRule)] },
      { name: "channel", label: "Tilladelse gælder", render: ({ data }) => ({ ads: "Annoncering", email: "E-mail", sms: "SMS" })[string(data.channel)] ?? "Valgt kanal" },
      { name: "purpose", label: "Formål", render: ({ data }) => <Status value={data.purpose} /> },
    ]}
    before={<Card title="Årskort i Google Ads" subtitle="Se, hvem der har købt eller fornyet Årskort de seneste 300 dage i Klaviyo. Brug opgørelsen til at vurdere, hvem der skal se dine Årskort-annoncer."
      action={<Link className="button small" href={href("/audiences", { new: "1", grundlag: "klaviyo" })}>Opret Årskort-målgruppe<ArrowRight size={14} aria-hidden /></Link>}>
      <p className="muted">En målgruppe er en gemt regel. Vælg <strong>Evaluér målgruppe</strong> for at se antallet af personer, der opfylder den.</p>
    </Card>}
    details={(entry, refresh) => <AudienceDetails entry={entry} refresh={refresh} />}
    after={<div className="panel-grid">
      <Card title="Målgruppeoverlap" subtitle="Se hvor mange profiler der går igen i to målgrupper med samme opgørelsestid og identitetsgrundlag.">
        <form className="form" onSubmit={(event) => { event.preventDefault(); void overlap.run("Beregner overlap", "/audiences/overlap", { aId: first, bId: second }); }}>
          <div className="form-grid mobile-stack">
            <label className="field"><span>Målgruppe A</span><select value={first} onChange={(event) => setFirst(event.target.value)} required><option value="">Vælg</option>{entries.map((entry) => <option key={entry.id} value={entry.id}>{title(entry)}</option>)}</select></label>
            <label className="field"><span>Målgruppe B</span><select value={second} onChange={(event) => setSecond(event.target.value)} required><option value="">Vælg</option>{entries.map((entry) => <option key={entry.id} value={entry.id}>{title(entry)}</option>)}</select></label>
          </div>
          <button className="button" disabled={overlap.busy || !first || !second}><UsersRound size={15} aria-hidden />Beregn overlap</button>
          <OperationResult operation={overlap} render={(value) => value.intersection === null
            ? <p className="notice attention">Et målbart overlap kræver samme opgørelsestid og verificerede, fælles profilnøgler.</p>
            : <Definition values={[{ label: "I begge grupper", value: count(value.intersection) }, { label: "Unikke i alt", value: count(value.union) }]} />} />
        </form>
      </Card>
      <Card title="Kundeværdi over tid" subtitle="Se observerede køb og omsætning 30, 90, 180 og 365 dage efter første kendte køb.">
        <div className="form"><label className="field"><span>Opgørelsesdato</span><input type="date" value={asOf} onChange={(event) => setChosenDate(event.target.value)} /></label>
          <button className="button" disabled={cohorts.busy || !asOf} onClick={() => cohorts.run("Beregner kohorter", "/audiences/cohorts", { asOf: asOf + "T12:00:00Z" })}>Beregn kohorter</button>
          <OperationResult operation={cohorts} />
        </div>
      </Card>
    </div>} />;
}

function AudienceCreate({ firstPreset, onSaved }: { firstPreset: string; onSaved: (entry: Entry) => void }) {
  const { mode } = useWorkspace();
  const [preset, setPreset] = useState(firstPreset);
  const [rule, setRule] = useState<AudienceRule>(recentDayTicket);
  const [manualSegment, setSegment] = useState<string>();
  const segment = manualSegment ?? (mode === "demo" ? klaviyoMembershipFixture : "");
  const isKlaviyo = preset === "klaviyo";
  const initial = {
    name: presets.find((item) => item.value === preset && preset !== "custom")?.label.split(" · ")[0],
    purpose: "marketing", channel: "ads", requireConsent: true,
  };
  function choosePreset(next: string) {
    setPreset(next);
    setRule(next === "valid_membership" ? activeMembership : next === "custom" ? { op: "condition", field: "product", operator: "eq", value: "membership" } : recentDayTicket);
  }

  return <RecordEditor route="/audiences" fields={audienceFields} initial={initial} onSaved={onSaved} label="Gem målgruppe" customKind="audience"
    additionalDirty={preset !== firstPreset || JSON.stringify(rule) !== JSON.stringify(recentDayTicket) || manualSegment !== undefined}
    transform={(data) => {
      if (isKlaviyo && !klaviyoSegmentIdPattern.test(segment.trim())) throw new Error("Angiv id'et på det valgte Klaviyo-segment.");
      return { ...data, audienceSource: isKlaviyo ? "klaviyo" : "tickets",
        rule: isKlaviyo ? { op: "condition", field: "segment", operator: "eq", value: segment.trim() } : rule };
    }}>
    <label className="field"><span>Start med</span><select value={preset} onChange={(event) => choosePreset(event.target.value)}>
      {presets.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
    </select></label>
    {isKlaviyo ? <KlaviyoPicker value={segment} onChange={setSegment} />
      : <RuleEditor rule={rule} onChange={setRule} depth={0} label="Hvem skal med?" />}
  </RecordEditor>;
}

function KlaviyoPicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { mode, href } = useWorkspace();
  const choices = useId();
  const connections = useLoad<Collection>(mode && mode !== "demo" ? "/connections" : null);
  const row = rows(connections.data).find(({ data, archivedAt }) => !archivedAt && data.provider === "klaviyo");
  const config = object(row?.data.config);
  const configured = string(config.membership300SegmentId);
  const segmentAccess = object(object(row?.data.capabilities).segments);
  const examples = mode === "demo" ? [{ id: klaviyoMembershipFixture, label: "Årskort · 300 dage (demo)" }]
    : [...(configured ? [{ id: configured, label: "Årskort · 300 dage" }] : []),
      ...array(config.audienceSegments).map((entry) => object(entry)).map((entry) => ({ id: string(entry.id), label: string(entry.name) }))
        .filter(({ id }) => id && id !== configured)];

  return <fieldset className="rule-block">
    <legend>Medlemmer fra Klaviyo</legend>
    <label className="field"><span>Klaviyo-segment-id</span><input value={value} onChange={(event) => onChange(event.target.value)} type="text" maxLength={150} list={choices} autoComplete="off" />
      <datalist id={choices}>{examples.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}</datalist>
      <small className="field-help">Indsæt id’et fra adressen til segmentet i Klaviyo. Vælg segmentet, hvor køb eller fornyelse af Årskort tæller i 300 dage.</small>
    </label>
    {configured && configured !== value && <div><button type="button" className="button small" onClick={() => onChange(configured)}>Brug det gemte Årskort-segment</button></div>}
    {mode === "demo" ? <p className="muted">Demoen bruger en syntetisk medlemsliste.</p>
      : <div className="status-row"><Status value={config.paused ? "paused" : segmentAccess.status === "verified" && row?.data.source === "provider" ? "ok" : "unknown"}
        label={config.paused ? "Forbindelsen er pauset" : segmentAccess.status === "verified" && row?.data.source === "provider" ? "Læseadgang kontrolleret" : "Læseadgang afventer kontrol"} />
        <Link className="text-button" href={href("/connections", { id: row?.id })}>Til Klaviyo-forbindelsen</Link></div>}
  </fieldset>;
}

type RuleDraft = { version: number; rule: AudienceRule };
const sourceProblems: Record<string, string> = {
  missing_segment: "Vælg et eksisterende Klaviyo-segment og kontrollér id’et.",
  missing_access: "Klaviyo-evaluering kræver læseadgang til segmenter og profiler samt en privat nøgle til pseudonymisering.",
  paused: "Klaviyo-forbindelsen er pauset. Åbn Data og forbindelser for at kontrollere opsætningen.",
  missing_data: "Der er ingen importerede profiler i det valgte dataområde.",
};

function AudienceDetails({ entry, refresh }: { entry: Entry; refresh: () => void }) {
  const { href, mode, asOf: workspaceTime } = useWorkspace();
  const [draft, setDraft] = useState<RuleDraft>();
  const savedRule = (entry.data.rule ?? recentDayTicket) as AudienceRule;
  const rule = draft?.version === entry.version ? draft.rule : savedRule;
  const source = audienceSourceFor(entry.data.audienceSource, savedRule);
  const isKlaviyo = source === "klaviyo";
  const [chosenDate, setChosenDate] = useState("");
  const today = localDate(workspaceTime ? new Date(workspaceTime) : undefined);
  const date = chosenDate || string(entry.data.asOf).slice(0, 10) || today;
  const [destination, setDestination] = useState("google");
  const [campaignType, setCampaignType] = useState("SEARCH");
  const [notice, setNotice] = useState("");
  const [saveError, setSaveError] = useState<Error>();
  const [saving, setSaving] = useState(false);
  const dirty = JSON.stringify(rule) !== JSON.stringify(savedRule);
  useUnsaved(dirty);
  const evaluation = useOperation();
  const preview = useOperation();
  const route = "/audiences/" + entry.id;
  const lastEvaluation = useLoad<Data | null>(entry.archivedAt ? null : route + "/evaluation");
  const evaluationInput = isKlaviyo ? {} : { date };
  const currentEvaluation = evaluation.result ? object(evaluation.result) : lastEvaluation.data;
  const setRule = (rule: AudienceRule) => setDraft({ version: entry.version, rule });

  async function save() {
    setSaveError(undefined);
    setSaving(true);
    try {
      if (isKlaviyo && !klaviyoSegment(rule)) throw new Error("Angiv id'et på det valgte Klaviyo-segment.");
      await request<Entry>(route, { method: "PATCH", body: { version: entry.version, rule } });
      setNotice("Målgruppereglen er gemt.");
      evaluation.reset();
      preview.reset();
      lastEvaluation.reload();
      refresh();
    } catch (error) {
      setSaveError(error instanceof Error ? error : new Error("Reglen kunne ikke gemmes."));
    } finally {
      setSaving(false);
    }
  }

  return <div className="content-stack" data-unsaved={dirty}>
    <div className="status-row"><strong>{sourceLabels[source]}</strong>{mode === "demo" && <Status value="demo" label="Syntetiske profiler" />}</div>
    {entry.data.description ? <p>{string(entry.data.description)}</p> : null}
    <section className="content-stack" aria-label="Segmentregel">
      <h3><GitBranch size={16} aria-hidden /> Segmentregel</h3>
      {isKlaviyo ? <KlaviyoPicker value={rule.op === "condition" ? string(rule.value) : ""} onChange={(id) => setRule({ op: "condition", field: "segment", operator: "eq", value: id.trim() })} />
        : <RuleEditor rule={rule} onChange={setRule} depth={0} label="Hvem skal med?" />}
      <div className="button-row"><button className="button" disabled={saving || !dirty || Boolean(entry.archivedAt)} onClick={save}><Save size={15} aria-hidden />Gem regel</button>
        {dirty && <span className="muted">Gem ændringen før evaluering og eksport.</span>}</div>
      {notice && !dirty && <p className="notice success" role="status">{notice}</p>}{saveError && <Fault error={saveError} />}
    </section>

    <section className="content-stack" aria-label="Evaluering af målgruppe">
      <h3>Se hvem reglen finder</h3>
      <p className="muted">{isKlaviyo ? "Evaluering læser det aktuelle segment. Udsendelses- og annonceindstillinger er adskilt fra opslaget."
        : "Evaluering bruger importerede, pseudonyme ordre-, kort- og besøgsdata. Resultatet gemmes som en opgørelse for den valgte dato."}</p>
      {!isKlaviyo && <label className="field"><span>Opgørelsesdato</span><input type="date" max={today} value={date} onChange={(event) => setChosenDate(event.target.value)} /></label>}
      <div className="button-row"><button className="button primary" disabled={evaluation.busy || dirty || Boolean(entry.archivedAt) || (!isKlaviyo && !date)} onClick={() => evaluation.run("Evaluerer målgruppe", route + "/evaluate", evaluationInput)}><Play size={15} aria-hidden />Evaluér målgruppe</button></div>
      {!dirty && <OperationResult operation={evaluation} render={(value) => <AudienceResult value={value} />} />}
      {!dirty && !evaluation.busy && !evaluation.result && currentEvaluation && <AudienceResult value={currentEvaluation} />}
      {lastEvaluation.error && !evaluation.result && <Fault error={lastEvaluation.error} retry={lastEvaluation.reload} />}
    </section>

    {!entry.archivedAt && <section className="content-stack" aria-label="Følg op på målgruppen">
      <h3>Følg op på målgruppen</h3>
      <p className="muted">Gem en handling, hvis du vil huske at vurdere, om gruppen skal holdes ude af en annoncekampagne.</p>
      <div><Link className="button" href={href("/actions", { new: "1", audienceId: entry.id, audienceName: title(entry) })}>Opret opfølgning<ArrowRight size={14} aria-hidden /></Link></div>
    </section>}

    <form className="form" onSubmit={(event) => { event.preventDefault(); void preview.run("Validerer eksport", route + "/export-preview", { destination, campaignType, ...evaluationInput }); }}>
      <h3>Kontrollér om målgruppen kan eksporteres</h3>
      <p className="muted">Forhåndsvisningen kontrollerer datagrundlag, tilladelse og platformens krav. Den interne CSV bruger pseudonyme profilnøgler.</p>
      <div className="form-grid mobile-stack"><label className="field"><span>Destination</span><select value={destination} onChange={(event) => { setDestination(event.target.value); preview.reset(); }}>
        <option value="google">Google Ads</option><option value="meta">Meta</option><option value="internal">Intern CSV</option>
      </select></label>{destination === "google" && <label className="field"><span>Kampagnetype</span><select value={campaignType} onChange={(event) => { setCampaignType(event.target.value); preview.reset(); }}>
        <option value="SEARCH">Search</option><option value="PERFORMANCE_MAX">Performance Max</option><option value="DISPLAY">Display</option><option value="VIDEO">Video</option>
      </select></label>}</div>
      <div><button className="button" disabled={preview.busy || dirty || Boolean(entry.archivedAt) || (!isKlaviyo && !date)}><Download size={15} aria-hidden />Forhåndsvis eksport</button></div>
      {!dirty && <OperationResult operation={preview} render={(value) => <ExportPreview value={value} />} />}
    </form>
  </div>;
}

function ExportPreview({ value }: { value: Data }) {
  const download = string(value.download_url ?? value.downloadUrl);
  const prepared = value.status === "prepared";
  const reasons = array<string>(value.reasons);
  return <div className="content-stack">
    <div className="status-row"><Status value={prepared ? "ok" : "unknown"} label={prepared ? "Forberedt" : value.destinationCapability === "unsupported" ? "Uegnet kampagnetype" : "Afventer opsætning"} /><span className="muted">Status hos annonceplatformen · Ingen upload</span></div>
    <Definition values={[
      { label: "Matcher reglen", value: value.coverage === "missing" ? "—" : count(value.size) },
      { label: "Med registreret tilladelse", value: value.coverage === "missing" || value.consentChecked === false ? "—" : count(value.activatable) },
      { label: "Matchet hos platformen", value: count(value.matchCount) },
    ]} />
    {reasons.length > 0 && <ul className="evidence-list">{reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
    {/^\/api\/v1\/audiences\/[a-f0-9-]+\/exports\/[a-f0-9-]+\/download$/.test(download) && <div><a className="button" href={download} download><Download size={15} aria-hidden />Hent intern segment-CSV</a></div>}
  </div>;
}

function AudienceResult({ value }: { value: Data }) {
  const missing = value.coverage === "missing";
  const sourceStatus = string(value.sourceStatus);
  const statusLabel = value.evidenceMode === "demo" ? "Demonstrationsdata"
    : value.evidenceMode === "provider" ? "Aflæst i Klaviyo" : value.source === "klaviyo" ? "Klaviyo-segment" : "Lokale billet- og kortdata";
  const reasons = Object.entries(object(value.reasons));
  return <Card title="Seneste opgørelse" subtitle={dateText(value.asOf)}>
    <div className="content-stack">
      <div className="status-row"><Status value={value.coverage} /><span className="muted">{statusLabel}</span></div>
      {missing ? <p className="muted">{sourceProblems[sourceStatus] ?? "Der mangler data til at opgøre målgruppen."}</p> : <>
        <Definition values={[
          { label: "Matcher reglen", value: count(value.count) },
          { label: "Med dokumenteret tilladelse", value: value.consentChecked === false ? "—" : count(value.activatable) },
          { label: "Matcher ikke", value: count(value.excluded) },
          { label: "Uafklaret på grund af manglende felter", value: count(value.unknown) },
        ]} />
        <p className="muted">{value.consentChecked === false ? "Tilladelse er slået fra for denne lokale evaluering." :
          "Tilladelse opgøres for den valgte kanal og det valgte formål. Platformens egne krav vurderes i eksportforhåndsvisningen."}</p>
        {value.source === "klaviyo" && <p className="muted">Ved opslag i Klaviyo omfatter grundlaget medlemmer af det valgte segment. Annoncetilladelse dokumenteres særskilt.</p>}
        {reasons.length > 0 && <details className="disclosure"><summary>Hvorfor kom profilerne med?</summary>
          <Definition values={reasons.map(([reason, countValue]) => {
            const [field, state] = reason.split(":");
            const label = field === "activation" ? (state === "unknown_consent" ? "Tilladelse er ukendt" : "Tilladelse er afvist")
              : (fieldLabels[field] ?? field) + " · " + ({ match: "passer", no_match: "passer ikke", unknown: "mangler oplysninger" }[state] ?? state);
            return { label, value: count(countValue) };
          })} />
        </details>}
      </>}
    </div>
  </Card>;
}
function RuleEditor({ rule, onChange, depth, label }: { rule: AudienceRule; onChange: (rule: AudienceRule) => void; depth: number; label: string }) {
  const op = rule.op;
  function changeKind(value: string) {
    if (value === "not") onChange({ op: "not", rule: op === "condition" ? rule : recentDayTicket });
    else if (value === "and" || value === "or") onChange({ op: value, rules: op === "and" || op === "or" ? rule.rules : [rule] });
    else onChange(recentDayTicket);
  }
  return <fieldset className="rule-block">
    <legend>{label}</legend>
    {depth < 4 && <label className="field"><span>Sådan hænger reglerne sammen</span><select value={op} onChange={(event) => changeKind(event.target.value)}>
      {ruleKinds.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
    </select></label>}
    {rule.op === "condition" && <ConditionEditor rule={rule} onChange={onChange} />}
    {rule.op === "not" && <RuleEditor rule={rule.rule} onChange={(child) => onChange({ ...rule, rule: child })} depth={depth + 1} label="Betingelsen der vendes om" />}
    {(rule.op === "and" || rule.op === "or") && <>
      {rule.rules.map((child, index) => <div className="rule-child" key={index}>
        <RuleEditor rule={child} onChange={(updated) => onChange({ ...rule, rules: rule.rules.map((value, current) => current === index ? updated : value) })} depth={depth + 1} label={"Betingelse " + (index + 1)} />
        {rule.rules.length > 1 && <button type="button" className="icon-button" aria-label={"Fjern betingelse " + (index + 1)} onClick={() => onChange({ ...rule, rules: rule.rules.filter((_, item) => item !== index) })}><Trash2 size={15} aria-hidden /></button>}
      </div>)}
      <button type="button" className="button small" onClick={() => onChange({ ...rule, rules: [...rule.rules, recentDayTicket] })} disabled={rule.rules.length >= 25}><Plus size={14} aria-hidden />Tilføj betingelse</button>
    </>}
  </fieldset>;
}

function ConditionEditor({ rule, onChange }: { rule: Condition; onChange: (rule: Condition) => void }) {
  const { asOf } = useWorkspace();
  const canChangeField = rule.field !== "segment";
  const field = rule.field === "segment" ? { label: "Klaviyo-segment fra tidligere regel", type: "text", choices: undefined } as const : ticketFields[rule.field];
  const choicesId = useId();
  const type = field.type;
  const operators: Condition["operator"][] = type === "window" ? ["within_days"] : type === "boolean" ? ["is_true", "is_false"]
    : type === "date" ? ["eq", "neq", "before", "after", "gte", "lte"] : type === "number" ? ["eq", "neq", "gte", "lte"] : ["eq", "neq", "in"];
  const selectedOperator = type === "boolean" && (rule.operator === "eq" || rule.operator === "neq")
    ? (Boolean(rule.value) !== (rule.operator === "neq") ? "is_true" : "is_false") : rule.operator;
  function changeField(fieldName: TicketField) {
    const next = ticketFields[fieldName];
    onChange(next.type === "boolean" ? { op: "condition", field: fieldName, operator: "is_true" }
      : next.type === "window" ? recentDayTicket
        : { op: "condition", field: fieldName, operator: "eq", value: next.type === "date" ? localDate(asOf ? new Date(asOf) : undefined) : next.type === "number" ? 0 : next.choices?.[0]?.value ?? "" });
  }
  return <div className="form-grid mobile-stack">
    <label className="field"><span>Betingelse</span><select value={rule.field} onChange={(event) => changeField(event.target.value as TicketField)}>
      {!canChangeField && <option value="segment">{field.label}</option>}
      {Object.entries(ticketFields).map(([id, { label }]) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    {type !== "window" && <label className="field"><span>{type === "boolean" ? "Skal det være tilfældet?" : "Sammenligning"}</span>
      <select value={selectedOperator} onChange={(event) => {
        const operator = event.target.value as Condition["operator"];
        onChange({ ...rule, operator, value: type === "boolean" ? undefined : operator === "in"
          ? [string(rule.value)] : Array.isArray(rule.value) ? rule.value[0] : rule.value });
      }}>{operators.map((id) => <option key={id} value={id}>{operatorLabels[id]}</option>)}</select>
    </label>}
    {type !== "boolean" && <label className="field"><span>{type === "window" ? "Kalenderdage" : rule.operator === "in" ? "Værdier med komma" : "Værdi"}</span>
      <input type={type === "date" ? "date" : type === "window" || type === "number" ? "number" : "text"} value={Array.isArray(rule.value) ? rule.value.join(",") : string(rule.value)}
        min={type === "window" ? 1 : undefined} max={type === "window" ? 3660 : undefined}
        list={field.choices && rule.operator !== "in" ? choicesId : undefined} onChange={(event) => onChange({ ...rule,
          value: rule.operator === "in" ? event.target.value.split(",").map((item) => item.trim()) : type === "window" || type === "number" ? Number(event.target.value) : event.target.value })} />
      {field.choices && <datalist id={choicesId}>{field.choices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</datalist>}
    </label>}
    {rule.field === "recentDayTicket" && <p className="field-help full">Der skal være en betalt dagsbillet i perioden. Fuldt refunderede billetter holdes ude.</p>}
    {rule.field === "validMembership" && <p className="field-help full">Bruger kortets status samt start- og slutdato i billet- og kortdata.</p>}
  </div>;
}
