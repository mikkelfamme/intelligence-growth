"use client";

import Link from "next/link";
import { Archive, Calculator, Download, Plus, RotateCcw, Save } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { alertBases } from "../../domain/alerts";
import { todayMetrics } from "../../domain/today";
import { isRetiredSetting } from "../../domain/workspace-visibility";
import { count, object, request, rows, scoped, string, title, useLoad, type Collection, type Data, type Entry, type Scope } from "../api";
import { modules } from "../nav";
import { Card, Definition, Drawer, Fault, PageHeader, Status } from "../primitives";
import { OperationResult, useOperation } from "../operations";
import { options, RecordEditor, type InputField } from "../records";
import { useWorkspace } from "../workspace";
import { SystemPanel } from "./connections";
import { CampaignSettings } from "./campaign-settings";
import { CampaignViewSettings } from "./campaign-view-settings";
import { EconomyViewSettings } from "./economy-view-settings";

const types = options(
  ["text", "Tekst"], ["long_text", "Længere tekst"], ["integer", "Heltal"], ["decimal", "Decimaltal"], ["currency", "Valuta"],
  ["date", "Dato"], ["select", "Valg"], ["multi_select", "Flervalg"], ["boolean", "Ja/nej"], ["url", "URL"], ["relation", "Relation"],
);
const routeChoices = modules.map(({ id, title: label }) => ({ value: id, label }));
const editTypes = options(["action", "Handling"], ["campaign", "Kampagne"], ["audience", "Målgruppe"]);
const appRules = options(
  ["budget_overrun", "Budgetoverskridelse"], ["unclassified_spend", "Uklassificeret forbrug"],
  ["source_quality", "Problemer med data"], ["audience_unknown", "Mangler viden om målgruppe"],
);
const inputName: InputField = { name: "name", label: "Navn", required: true, full: true };
const definitions: Record<string, { title: string; details: string; fields: InputField[] }> = {
  preferences: { title: "Visning", details: "Gem tema og datatæthed.", fields: [
    { ...inputName, default: "Min visning" },
    { name: "theme", label: "Tema", type: "select", choices: options(["light", "Lys"], ["dark", "Mørk"], ["system", "System"]), required: true, default: "light" },
    { name: "density", label: "Datatæthed", type: "select", choices: options(["comfortable", "Behagelig"], ["compact", "Kompakt"]), required: true, default: "comfortable" },
  ] },
  category: { title: "Kategorier", details: "Produkt, marked, kanal og funnelrolle.", fields: [
    inputName, { name: "dimension", label: "Dimension", type: "select", required: true, default: "product", choices: options(["product", "Produkt"], ["market", "Marked"], ["channel", "Kanal"], ["funnel", "Funnel"]) },
    { name: "value", label: "Stabil værdi", required: true }, { name: "description", label: "Definition", type: "textarea" },
  ] },
  custom_field: { title: "Egne felter", details: "Tilføj felter med stabilt id, type og validering.", fields: [
    inputName,
    { name: "entityType", label: "Objekttype", type: "select", choices: editTypes, required: true, default: "action" },
    { name: "fieldId", label: "Stabilt id", help: "Tomt felt afleder id fra navnet ved oprettelse." },
    { name: "type", label: "Datatype", type: "select", required: true, default: "text", choices: types },
    { name: "help", label: "Hjælpetekst" }, { name: "required", label: "Feltet er påkrævet", type: "checkbox" },
    { name: "options", label: "Valgmuligheder", type: "json", help: 'Brug ["Valg A","Valg B"] eller id og label pr. valg.' },
    { name: "validation", label: "Validering", type: "json", help: 'Eksempel {"maxLength":120}. For relationer kan objekttypen angives.' },
    { name: "defaultValue", label: "Standardværdi", type: "json", help: 'Skriv tekst med anførselstegn, eller indtast et tal eller en boolesk værdi.' },
  ] },
  view: { title: "Gemte visninger", details: "Gem periode, filtre og modul som en genvej.", fields: [
    inputName, { name: "route", label: "Modul", type: "select", choices: routeChoices, required: true },
    { name: "filters", label: "Filtre", type: "json", help: "Den aktive periode og filtrene er udfyldt ved oprettelse." },
  ] },
  comparison_period: { title: "Navngivne perioder", details: "Genbrug en analyseperiode i arbejdsområdet.", fields: [
    inputName,
    { name: "filters", label: "Start og slut", type: "json", help: 'Brug f.eks. {"from":"2027-01-01","to":"2027-01-31"}.' },
  ] },
  rule: { title: "Handlingsregler", details: "Vælg hvad der skal give et signal, og hvor vigtigt det er.", fields: [
    inputName,
    { name: "rule", label: "Regeltype", type: "select", choices: appRules, required: true, default: "budget_overrun" },
    { name: "severity", label: "Alvorlighed", type: "select", required: true, default: "attention", choices: options(["info", "Information"], ["attention", "Opmærksomhed"], ["critical", "Kritisk"]) },
    { name: "active", label: "Aktiveret", type: "checkbox", default: true },
    { name: "thresholds", label: "Tærskler", type: "json", help: 'Eksempel {"absoluteBudgetOverrun":"5000","relativeBudgetOverrun":0.1}.' },
    { name: "fieldIds", label: "Egne felter i reglen", type: "json", help: "Tilføj de stabile felt-id’er i en liste." },
    { name: "description", label: "Forklaring", type: "textarea" },
  ] },
  alert: { title: "Alarmer", details: "Få besked på forsiden, når et nøgletal passerer din grænse. Uden egne alarmer bruges tre standardalarmer: færre ordrer, dyrere ordrer og højt forbrug i dag. Intet sendes ud af appen.", fields: [
    inputName,
    { name: "metric", label: "Nøgletal", type: "select", required: true, default: "orders", choices: todayMetrics.map(({ key, label }) => ({ value: key, label })) },
    { name: "basis", label: "Sammenlign", type: "select", required: true, default: "normal", choices: alertBases.map(([value, label]) => ({ value, label })) },
    { name: "condition", label: "Alarm når tallet er", type: "select", required: true, default: "below", choices: options(["below", "Under grænsen"], ["above", "Over grænsen"]) },
    { name: "severity", label: "Alvorlighed", type: "select", required: true, default: "attention", choices: options(["info", "Information"], ["attention", "Opmærksomhed"], ["critical", "Kritisk"]) },
    { name: "threshold", label: "Grænse", type: "number", required: true, min: 0, default: 25, full: true, help: "I procent, når du sammenligner (25 betyder 25 %). Ved absolut værdi i nøgletallets enhed, fx kroner." },
    { name: "active", label: "Aktiveret", type: "checkbox", default: true },
    { name: "description", label: "Hvad gør du, når alarmen går?", type: "textarea" },
  ] },
  action_policy: { title: "Prioritering af handlinger", details: "Vægt frist, betydning, datastyrke og indsats.", fields: [
    { ...inputName, default: "Prioriteringspolitik" },
    { name: "weights", label: "Vægte for prioritering", type: "json", default: { urgency: 3, impact: 2, evidence: 2, effort: 1 }, help: "Hver vægt kan ligge mellem 0 og 10." },
    { name: "absoluteBudgetOverrun", label: "Beløbsgrænse for budgetafvigelse", type: "decimal" },
    { name: "relativeBudgetOverrun", label: "Relativ grænse som andel", type: "number", min: 0 },
    { name: "unknownAudienceFraction", label: "Grænse for ukendt målgruppeandel", type: "number", min: 0, max: 1 },
  ] },
  budget_policy: { title: "Grundlag for budgetskøn", details: "Vælg, hvor mange dages forbrug der skal være registreret, før appen viser et skøn.", fields: [
    { ...inputName, default: "Grundlag for budgetskøn" }, { name: "minCompleteDays", label: "Mindste antal dage med fulde forbrugstal", type: "number", required: true, min: 0, max: 3660, default: 7 },
  ] },
  funnel_targets: { title: "Funnelspænd", details: "Ønskede fordelinger pr. formål og marked.", fields: [
    inputName, { name: "market", label: "Marked" },
    { name: "targets", label: "Fordelingsspænd i procent", type: "json", required: true, help: 'Eksempel {"awareness":{"minimum":15,"maximum":30}}.' },
  ] },
  ai: { title: "AI-assistent", details: "Angiv provider, model, instruktioner og lofter.", fields: [
    { ...inputName, default: "Assistentindstillinger" },
    { name: "provider", label: "Provider", type: "select", required: true, default: "none", choices: options(["none", "Ingen sprogmodel"], ["openai", "OpenAI"], ["anthropic", "Anthropic"]) },
    { name: "model", label: "Model-id", help: "Indtast et model-id med verificeret kontoadgang." },
    { name: "responseLength", label: "Svarlængde", type: "select", choices: options(["short", "Kort"], ["long", "Uddybende"]) },
    { name: "timeoutMs", label: "Tidsgrænse (ms)", type: "number", min: 1000, max: 60000, default: 20000 },
    { name: "maxInputTokens", label: "Maks. inputtokens", type: "number", min: 1000, max: 40000 },
    { name: "maxOutputTokens", label: "Maks. outputtokens", type: "number", min: 100, max: 4000 },
    { name: "dailyTokenLimit", label: "Dagligt tokenloft", type: "number", min: 1, max: 50_000_000 },
    { name: "monthlyTokenLimit", label: "Månedligt tokenloft", type: "number", min: 1, max: 500_000_000 },
    { name: "dailyUsdLimit", label: "Dagligt prisloft (USD)", type: "number", min: 0, max: 10000 },
    { name: "monthlyUsdLimit", label: "Månedligt prisloft (USD)", type: "number", min: 0, max: 100000 },
    { name: "storeConversations", label: "Gem svar med evidens og scope", type: "checkbox", default: true },
    { name: "instructions", label: "Personlige arbejdsinstruktioner", type: "textarea" },
  ] },
  formula: { title: "Gemte formler", details: "Versionér godkendte måleformler.", fields: [
    inputName, { name: "expression", label: "Formel", type: "textarea", required: true, help: "Brug godkendte målefelter og fx safe_divide(klik, eksponeringer)." },
  ] },
};

export function Settings() {
  const { filters, scope, mode, href } = useWorkspace();
  const router = useRouter();
  const [showArchived, setShowArchived] = useState(false);
  const response = useLoad<Collection>(showArchived ? "/settings?archived=true" : "/settings");
  const requestedId = filters.get("id");
  const requested = useLoad<Entry>(requestedId ? "/settings/" + encodeURIComponent(requestedId) : null);
  const [ownEdit, setEdit] = useState<{ kind: string; entry?: Entry } | undefined>(() => {
    const initial = filters.get("section");
    return initial && initial in definitions ? { kind: initial } : undefined;
  });
  const [saved, setSaved] = useState("");
  const [error, setError] = useState<Error>();
  const [pending, setPending] = useState(false);
  const entries = rows(response.data).filter(({ data }) => !isRetiredSetting(data));
  const edit = ownEdit ?? (requested.data && !isRetiredSetting(requested.data.data) ? { kind: string(requested.data.data.kind), entry: requested.data } : undefined);
  const config = edit ? definitions[edit.kind] : undefined;
  const selected = edit?.entry;
  const newValues: Data = edit?.kind === "view" ? { route: "overview", filters: scope } : edit?.kind === "comparison_period" ? { filters: { from: scope.from, to: scope.to } } : {};
  async function archive(entry: Entry) {
    const action = entry.archivedAt ? "restore" : "archive";
    setError(undefined);
    setPending(true);
    try {
      const { data } = await request<Entry>("/settings/" + entry.id + "/" + action, { method: "POST", body: { version: entry.version } });
      changed(data);
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Indstillingen kunne ikke ændres."));
    } finally {
      setPending(false);
    }
  }
  function changed(entry: Entry) {
    setEdit({ kind: string(entry.data.kind), entry });
    setSaved("Indstillingen er gemt.");
    response.reload();
    if (entry.data.kind === "preferences" && !entry.archivedAt) {
      const selected = string(entry.data.theme, "light");
      const theme = selected === "system" ? window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light" : selected;
      document.documentElement.dataset.theme = theme;
      document.documentElement.dataset.density = string(entry.data.density, "comfortable");
      localStorage.setItem("growth-theme", theme);
      localStorage.setItem("growth-density", string(entry.data.density, "comfortable"));
      window.dispatchEvent(new Event("growth-preferences"));
    }
  }
  function launch(kind: string, entry?: Entry) {
    setSaved("");
    setError(undefined);
    setEdit({ kind, entry });
  }
  function close() {
    setEdit(undefined);
    if (requestedId) router.replace(href("/settings"), { scroll: false });
  }
  return <>
    <PageHeader title="Indstillinger" description="Redigér personlige præferencer, egne felter, regler og analyseopsætning."
      action={mode === "production" ? <form action="/auth/logout" method="POST"><button className="button">Log ud</button></form> : undefined} />
    <div className="content-stack">
      {response.error && <Fault error={response.error} retry={response.reload} />}
      {requested.error && <Fault error={requested.error} retry={requested.reload} />}
      <Card title="Visninger" subtitle="Vælg de nøgletal og kolonner, du vil se til daglig."
        action={<Link className="button small" href={href("/overview", { layout: "edit" })}>Tilpas Mit overblik</Link>}>
        <div className="settings-grid"><CampaignViewSettings /><EconomyViewSettings /></div>
      </Card>
      <CampaignSettings />
      <div className="settings-grid">
        {Object.entries(definitions).map(([kind, config]) => {
          const matches = entries.filter(({ data, archivedAt }) => data.kind === kind && Boolean(archivedAt) === showArchived);
          return <Card key={kind} title={config.title} subtitle={config.details} action={<button className="icon-button" onClick={() => launch(kind)} aria-label={"Opret i " + config.title}><Plus size={17} aria-hidden /></button>}>
            {matches.length ? <ul className="preview-list">
              {matches.map((entry) => <li key={entry.id}><button className="text-button" onClick={() => launch(kind, entry)}>{title(entry)}</button>
                {["view", "comparison_period"].includes(kind) && !entry.archivedAt && <Link className="button small" href={scoped("/" + string(entry.data.route, "overview"), object(entry.data.filters) as Partial<Scope>)}>Åbn</Link>}</li>)}
            </ul> : <p className="muted">{showArchived ? "Ingen arkiverede indstillinger." : "Ingen gemte indstillinger."}</p>}
          </Card>;
        })}
      </div>
      <div><button className="button small" aria-pressed={showArchived} onClick={() => { setShowArchived(!showArchived); if (!showArchived) response.reload(); }}>{showArchived ? "Vis aktive indstillinger" : "Vis arkiverede indstillinger"}</button></div>
      <div className="panel-grid"><FormulaCard /><BackupCard /></div>
      <SystemPanel />
      <Link className="text-button" href="/api/v1/openapi" prefetch={false}>Se API-kontrakt</Link>
    </div>
    <Drawer open={Boolean(edit)} onOpenChange={(open) => { if (!open) close(); }} title={selected ? title(selected) : config?.title ?? "Indstilling"} description={config?.details}>
      {edit && config && <div className="content-stack">
        {selected?.archivedAt ? <Status value="archived" /> : <RecordEditor route="/settings" entry={selected} fields={
          selected && edit.kind === "custom_field" ? config.fields.filter(({ name }) => !["type", "entityType", "fieldId"].includes(name)) : config.fields
        } initial={newValues} transform={(value) => ({ ...value, kind: edit.kind })} onSaved={changed} />}
        {saved && <p className="notice success" role="status">{saved}</p>}
        {error && <Fault error={error} />}
        {selected && edit.kind === "custom_field" && !selected.archivedAt && <Migration entry={selected} changed={changed} />}
        {selected && edit.kind === "view" && !selected.archivedAt && <Link className="button" href={scoped("/" + string(selected.data.route, "overview"), object(selected.data.filters) as Partial<Scope>)}>Åbn gemt visning</Link>}
        {selected && <div><button className="button small" onClick={() => archive(selected)} disabled={pending}>
          {selected.archivedAt ? <><RotateCcw size={15} aria-hidden />Gendan</> : <><Archive size={15} aria-hidden />Arkivér</>}
        </button></div>}
      </div>}
    </Drawer>
  </>;
}

function FormulaCard() {
  const [expression, setExpression] = useState("safe_divide(klik, eksponeringer)");
  const [fields, setFields] = useState('{"klik":{"value":20,"unit":"count"},"eksponeringer":{"value":1100,"unit":"count"}}');
  const [validation, setValidation] = useState("");
  const operation = useOperation();
  function evaluate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setValidation("");
    try {
      void operation.run("Validerer formel", "/settings/formula", { expression, fields: JSON.parse(fields) });
    } catch {
      setValidation("Testværdierne skal være gyldig JSON.");
    }
  }
  return <Card title="Formelbygger" subtitle="Afprøv en måleformel med de samme enhedsregler som domænemotoren.">
    <form className="form" onSubmit={evaluate}>
      <label className="field"><span>Formel</span><input value={expression} onChange={(event) => setExpression(event.target.value)} required /></label>
      <label className="field"><span>Testfelter og måleenheder</span><textarea className="mono" rows={3} value={fields} onChange={(event) => setFields(event.target.value)} required /></label>
      {validation && <p className="field-error" role="alert">{validation}</p>}
      <div><button className="button primary" disabled={operation.busy}><Calculator size={15} aria-hidden />Kontrollér formel</button></div>
    </form>
    <OperationResult operation={operation} />
  </Card>;
}

function Migration({ entry, changed }: { entry: Entry; changed: (value: Entry) => void }) {
  const [type, setType] = useState(string(entry.data.type));
  const [error, setError] = useState<Error>();
  const operation = useOperation();
  const result = object(operation.result);
  const route = "/settings/" + entry.id;
  const [target, setTarget] = useState("");
  async function preview() {
    setError(undefined);
    try {
      const input = target ? object(JSON.parse(target)) : {};
      await operation.run("Kontrollerer datatypemigrering", route + "/migration-preview", { version: entry.version, target: { ...input, type } });
    } catch {
      setError(new Error("Migrationsindstillingerne skal være gyldig JSON."));
    }
  }
  async function save() {
    setError(undefined);
    try {
      const input = target ? object(JSON.parse(target)) : {};
      const response = await request<Data>(route + "/migration-commit", { method: "POST", body: { version: entry.version, target: { ...input, type }, previewToken: result.token } });
      const record = object(response.data.record ?? response.data);
      if (record.id) changed(record as unknown as Entry);
      operation.reset();
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Migreringen kunne ikke gemmes."));
    }
  }
  return <details className="disclosure"><summary>Skift datatype med forhåndsvisning</summary>
    <div className="form">
      <label className="field"><span>Ny datatype</span><select value={type} onChange={(event) => { setType(event.target.value); operation.reset(); }}>
        {types.map(({ value, label }) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label className="field"><span>Valgfrie indstillinger for ny type</span><textarea rows={3} className="mono" value={target} onChange={(event) => { setTarget(event.target.value); operation.reset(); }} /></label>
      <div className="button-row"><button className="button" disabled={operation.busy || type === entry.data.type} onClick={preview}>Forhåndsvis migrering</button>
        <button className="button primary" disabled={!result.valid || !result.token} onClick={save}><Save size={15} aria-hidden />Gennemfør migrering</button></div>
      {error && <Fault error={error} />}
      <OperationResult operation={operation} />
    </div>
  </details>;
}

function BackupCard() {
  const operation = useOperation({ resume: true });
  const data = object(operation.result);
  const file = string(data.download_url ?? data.downloadUrl);
  return <Card title="Sikkerhedskopi og eksport" subtitle="Vælg dokumenteret JSON-eksport eller en krypteret kopi til backupdestinationen.">
    <div className="content-stack">
      <div className="button-row">
        <button className="button primary" disabled={operation.busy} onClick={() => operation.run("Opretter JSON-eksport", "/exports")}><Download size={15} aria-hidden />Opret JSON-eksport</button>
        <button className="button" disabled={operation.busy} onClick={() => operation.run("Starter krypteret backup", "/backups")}>Start krypteret backup</button>
      </div>
      <OperationResult operation={operation} render={(result) => <Definition values={[
        { label: "Kvittering", value: string(result.id ?? result.name, "—") },
        { label: "Størrelse i byte", value: count(result.size) }, { label: "Checksum", value: string(result.checksum, "—") },
      ]} />} />
      {/^\/api\/v1\/exports\/[A-Za-z0-9-]+\/download$/.test(file) && <a className="button" href={file} download><Download size={15} aria-hidden />Hent JSON-eksport</a>}
    </div>
  </Card>;
}
