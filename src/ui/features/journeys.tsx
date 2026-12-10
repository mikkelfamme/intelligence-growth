"use client";

import { ArrowDown, Check, ChevronRight, CircleAlert, GitBranch, List, Play, Plus, Save, ShieldCheck, Trash2 } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { array, count, dateText, object, request, string, type Data, type Entry } from "../api";
import { Definition, Details, Drawer, Fault, Status } from "../primitives";
import { OperationResult, useOperation } from "../operations";
import { options, RecordModule, type InputField } from "../records";
import { useUnsaved, useWorkspace } from "../workspace";

type Node = { id: string; type: string } & Data;
type Graph = { name: string; description?: string; category: string; timing: string; reentry: Data; nodes: Node[] };
const nodeTypes = options(
  ["trigger", "Trigger"], ["condition", "Betingelse"], ["delay", "Ventetid"], ["wait_until_visit", "Vent til besøgsdato"],
  ["consent_check", "Tilladelseskontrol"], ["suppression_check", "Udelukkelseskontrol"], ["holdout", "Holdout"],
  ["message", "Besked"], ["track_outcome", "Observér udfald"], ["exit", "Afslut"],
);
const eventTypes = options(
  ["order_paid", "Ordre betalt"], ["order_refunded", "Ordre refunderet"], ["visit_date_changed", "Besøgsdato ændret"],
  ["ticket_scanned", "Billet scannet"], ["membership_started", "Kort oprettet"], ["membership_renewed", "Kort fornyet"],
  ["membership_expired", "Kort udløbet"], ["consent_changed", "Tilladelse ændret"],
);
const conditions = options(
  ["order_valid", "Gyldig ordre"], ["qualifying_ticket", "Kvalificeret billet"], ["visit_date_known", "Kendt besøgsdato"],
  ["visit_in_future", "Fremtidig besøgsdato"], ["scan_verified", "Verificeret scan"], ["membership_valid", "Gyldigt kort"],
  ["offer_eligible", "Tilbud berettiget"], ["product", "Produkt"], ["market", "Marked"], ["purchase_channel", "Købskanal"],
);
const categories = options(["service", "Service"], ["marketing", "Marketing"]);
const basicFields: InputField[] = [
  { name: "name", label: "Forløbsnavn", full: true, required: true },
  { name: "description", label: "Formål og forudsætninger", type: "textarea" },
];
function baseGraph(name: string): Graph {
  return { name, category: "service", timing: "app", reentry: { mode: "never" }, nodes: [
    { id: "trigger", type: "trigger", event: "order_paid", next: "consent" },
    { id: "consent", type: "consent_check", purpose: "service", yes: "suppression", no: "exit" },
    { id: "suppression", type: "suppression_check", yes: "message", no: "exit" },
    { id: "message", type: "message", content: { subject: "Praktisk information", preview: "", body: "Hej. Her er praktiske oplysninger om din billet.", language: "da", links: [] }, next: "exit" },
    { id: "exit", type: "exit", reason: "Afsluttet" },
  ] };
}
function typeLabel(type: unknown) {
  return nodeTypes.find(({ value }) => value === type)?.label ?? string(type, "Trin");
}

export function Journeys() {
  const { filters, mode } = useWorkspace();
  const isNew = filters.get("new") === "1";
  return <RecordModule route="/journeys" title="Gæsterejser" singular="gæsterejse" addLabel="Opret gæsterejse" description="Redigér forløb, simulér gæsteevents og kontrollér en Klaviyo-kladde."
    tableTitle="Gæsterejser og kladder" fields={basicFields} customKind="journey"
    transform={(data) => isNew ? { ...data, status: "draft", graph: baseGraph(string(data.name, "Nyt forløb")) } : data}
    columns={[
      { name: "category", label: "Formål", render: ({ data }) => <Status value={object(data.graph).category ?? data.category} /> },
      { name: "timing", label: "Timingmodel", render: ({ data }) => object(data.graph).timing === "klaviyo" ? "Klaviyo" : "Appstyret" },
      { name: "status", label: "Status", render: ({ data }) => <Status value={data.status ?? "draft"} /> },
    ]}
    details={(entry, refresh) => <JourneyDetails key={entry.id + ":" + entry.version} entry={entry} refresh={refresh} demo={mode === "demo"} />} />;
}

function JourneyDetails({ entry, refresh, demo }: { entry: Entry; refresh: () => void; demo: boolean }) {
  const initial = useMemo(() => {
    const saved = object(entry.data.graph);
    return Array.isArray(saved.nodes) ? saved as unknown as Graph : baseGraph(string(entry.data.name, "Nyt forløb"));
  }, [entry.data.graph, entry.data.name]);
  const [graph, setGraph] = useState(initial);
  const [tab, setTab] = useState("graph");
  const [saveNotice, setSaveNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Error>();
  const [customEvents, setCustomEvents] = useState(false);
  const [eventText, setEventText] = useState(JSON.stringify(entry.data.events ?? [], null, 2));
  const [asOf, setAsOf] = useState(string(entry.data.asOf ?? entry.data.simulationAt));
  const [fakeTimeout, setFakeTimeout] = useState(false);
  const [messageNode, setMessageNode] = useState("");
  const [externalAction, setExternalAction] = useState("deploy-draft");
  const [approval, setApproval] = useState<{ action: string; digest: string; diff: unknown; id?: string }>();
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [approvalError, setApprovalError] = useState<Error>();
  const [confirm, setConfirm] = useState(false);
  const [approvedStatus, setApprovedStatus] = useState("");
  const route = "/journeys/" + entry.id;
  const operation = useOperation({ resume: true });
  const dirty = JSON.stringify(graph) !== JSON.stringify(initial);
  const messages = graph.nodes.filter((node) => node.type === "message");
  const chosenNode = messages.find((node) => node.id === messageNode)?.id ?? messages[0]?.id;
  const releaseInput = { version: entry.version, ...(chosenNode ? { nodeId: chosenNode } : {}) };
  const result = object(operation.result);
  const providerStatus = result.providerStatus ?? object(result.release).status;
  const providerLabels: Record<string, string> = { draft: "Kladde", live: "Aktiv", manual: "Pauseret" };
  useUnsaved(dirty);

  async function save() {
    setSaving(true);
    setFailure(undefined);
    setSaveNotice("");
    try {
      await request<Entry>(route, { method: "PATCH", body: { version: entry.version, name: graph.name, graph } });
      setSaveNotice("Forløbet er gemt.");
      refresh();
    } catch (error) {
      setFailure(error instanceof Error ? error : new Error("Forløbet kunne ikke gemmes."));
    } finally {
      setSaving(false);
    }
  }

  function simulate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFailure(undefined);
    try {
      const events = customEvents ? JSON.parse(eventText) : undefined;
      void operation.run("Simulerer forløb", route + "/simulate", { version: entry.version, ...(asOf ? { asOf } : {}), ...(events ? { events } : {}) });
    } catch {
      setFailure(new Error("Eventsekvensen skal være gyldig JSON."));
    }
  }

  async function external(action: string) {
    setExternalAction(action);
    if (demo) {
      const labels: Record<string, string> = { "deploy-draft": "Opretter testkladde", "create-template": "Opretter testskabelon", activate: "Afprøver aktivering", pause: "Afprøver pause" };
      await operation.run(labels[action] ?? "Afprøver ændring", route + "/" + action, {
        ...releaseInput, ...(fakeTimeout && action === "deploy-draft" ? { fixtureFault: "timeout_after_create" } : {}),
      });
      refresh();
      return;
    }
    setApproval(undefined);
    setApprovalError(undefined);
    setApprovalOpen(true);
    setConfirm(false);
    setApprovedStatus("");
    try {
      const { data } = await request<Data>(route + "/prepare-approval", { method: "POST", body: { action, ...releaseInput } });
      setApproval({ action, digest: string(data.digest), diff: data.diff ?? data });
    } catch (error) {
      setApprovalError(error instanceof Error ? error : new Error("Ændringen kunne ikke forberedes."));
    }
  }

  async function approve() {
    if (!approval) return;
    try {
      const response = await request<Data>(route + "/prepare-approval", { method: "POST", body: { action: approval.action, ...releaseInput, digest: approval.digest, confirm: true } });
      const id = string(response.data.approvalId ?? response.data.id);
      if (!id) throw new Error("Der blev ikke registreret en godkendelse.");
      setApproval({ ...approval, id });
      setApprovedStatus("Godkendelsen er gemt. Den konkrete ændring kan nu udføres.");
    } catch (error) {
      setApprovalError(error instanceof Error ? error : new Error("Godkendelsen kunne ikke gemmes."));
    }
  }

  async function performApproved() {
    if (!approval?.id) return;
    setApprovalOpen(false);
    await operation.run("Udfører godkendt ændring", route + "/" + approval.action, { ...releaseInput, approvalId: approval.id });
    refresh();
  }

  return <div className="content-stack">
    <div className="status-row"><Status value={entry.data.status ?? "draft"} />{providerStatus ? <Status value={providerStatus} label={"Klaviyo · " + (providerLabels[string(providerStatus)] ?? string(providerStatus))} /> : null}<Status value={graph.category} />{demo && <span className="muted">Testforbindelse</span>}</div>
    {entry.data.description ? <p>{string(entry.data.description)}</p> : null}
    <div className="tabs" aria-label="Visning af rejse">
      <button aria-pressed={tab === "graph"} onClick={() => setTab("graph")}><GitBranch size={14} aria-hidden />Graf</button>
      <button aria-pressed={tab === "list"} onClick={() => setTab("list")}><List size={14} aria-hidden />Redigér trin</button>
    </div>
    {tab === "graph" ? <FlowGraph graph={graph} /> : <GraphEditor graph={graph} setGraph={setGraph} />}
    {dirty && <div className="button-row"><button className="button primary" disabled={saving} onClick={save}><Save size={15} aria-hidden />Gem graf</button><span className="muted">Ugemte ændringer</span></div>}
    {saveNotice && <p className="notice success" role="status">{saveNotice}</p>}
    {failure && <Fault error={failure} />}
    {messages.length > 1 && <FieldChoices label="Meddelelsestrin til Klaviyo" value={chosenNode ?? ""} choices={messages.map((node) => ({ value: node.id, label: string(object(node.content).subject, node.id) }))}
      onChange={(value) => { setMessageNode(value); operation.reset(); }} />}
    <div className="button-row"><button className="button" disabled={operation.busy || dirty} onClick={() => operation.run("Validerer forløb", route + "/validate", { version: entry.version })}><Check size={15} aria-hidden />Validér graf</button>
      <button className="button" disabled={operation.busy || dirty} onClick={() => operation.run("Kompilerer definition", route + "/compile", releaseInput)}>Kompilér til Klaviyo</button></div>
    <form className="form" onSubmit={simulate}>
      <label className="field"><span>Simuleret tidspunkt</span><input value={asOf} onChange={(event) => setAsOf(event.target.value)} placeholder="2027-01-27T12:00:00Z" />
        <span className="field-help">ISO 8601 med tidszone. Ved tomt felt bruges forløbets standard.</span>
      </label>
      {demo && <label className="field field-checkbox"><input type="checkbox" checked={customEvents} onChange={(event) => setCustomEvents(event.target.checked)} />Redigér eventsekvens</label>}
      {demo && customEvents && <label className="field"><span>Eventsekvens som JSON</span><textarea className="mono" rows={7} value={eventText} onChange={(event) => setEventText(event.target.value)} /></label>}
      <div><button className="button primary" disabled={operation.busy || dirty}><Play size={15} aria-hidden />Simulér forløb</button></div>
    </form>
    <div className="content-stack"><h3>Ekstern kladde og aktivering</h3>
      {demo && <label className="field field-checkbox"><input type="checkbox" checked={fakeTimeout} onChange={(event) => setFakeTimeout(event.target.checked)} />Simulér timeout efter oprettelse</label>}
      <div className="button-row">
        <button className="button" disabled={operation.busy || dirty} onClick={() => void external("create-template")}>{demo ? "Opret testskabelon" : "Forbered Klaviyo-skabelon"}</button>
        <button className="button" disabled={operation.busy || dirty} onClick={() => void external("deploy-draft")}>{demo ? "Opret testkladde" : "Forbered Klaviyo-kladde"}</button>
        <button className="button" disabled={operation.busy || dirty} onClick={() => operation.run("Afstemmer status", route + "/reconcile", { action: externalAction, ...releaseInput })}>{externalAction === "deploy-draft" ? "Afstem kladdestatus" : "Afstem ændring"}</button>
        <button className="button" disabled={operation.busy || dirty} onClick={() => void external("activate")}>{demo ? "Afprøv aktivering" : "Forbered aktivering"}</button>
        <button className="button" disabled={operation.busy || dirty} onClick={() => void external("pause")}>{demo ? "Afprøv pause" : "Forbered pause"}</button>
      </div>
    </div>
    <OperationResult operation={operation} render={(value, action) => action === "Simulerer forløb" || Array.isArray(value.runs) ? <Simulation value={value} /> : <FlowResult value={value} />} />
    <Drawer open={approvalOpen} onOpenChange={setApprovalOpen} size="modal" title="Gennemgå ekstern ændring" description="Godkend den konkrete version, og udfør derefter handlingen særskilt.">
      <div className="content-stack">
        {approvalError && <Fault error={approvalError} />}
        {approval && <><Details data={approval.diff} /><label className="field field-checkbox"><input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />Jeg har gennemgået ændringen</label>
          {approvedStatus && <p className="notice success">{approvedStatus}</p>}
          <div className="button-row"><button className="button" disabled={!confirm || Boolean(approval.id)} onClick={approve}><ShieldCheck size={15} aria-hidden />Gem godkendelse</button>
            <button className="button primary" disabled={!approval.id} onClick={performApproved}>Udfør ændring</button></div></>}
      </div>
    </Drawer>
  </div>;
}

function orderedNodes(graph: Graph) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const visited = new Set<string>();
  const output: Array<{ node: Node; depth: number; edge: string }> = [];
  function visit(id: string, depth: number, edge: string) {
    const node = nodes.get(id);
    if (!node || visited.has(id)) return;
    visited.add(id);
    output.push({ node, depth, edge });
    if (node.next) visit(string(node.next), depth, "Fortsæt");
    if (node.yes) visit(string(node.yes), depth + 1, "Ja");
    if (node.no) visit(string(node.no), depth + 1, "Nej");
  }
  for (const node of graph.nodes.filter(({ type }) => type === "trigger")) visit(node.id, 0, "Start");
  for (const node of graph.nodes) visit(node.id, 0, "Uden forbindelse");
  return output;
}
function FlowGraph({ graph }: { graph: Graph }) {
  return <ol className="journey-graph" aria-label="Forløbsgraf">{orderedNodes(graph).map(({ node, depth, edge }, index) => <li key={node.id} style={{ "--depth": Math.min(4, depth) } as React.CSSProperties}>
    {index > 0 && <span className="graph-edge"><ArrowDown size={14} aria-hidden />{edge}</span>}
    <div className="graph-node"><span>{typeLabel(node.type)}</span><strong>{string(object(node.content).subject ?? node.reason ?? node.event ?? node.field ?? node.id)}</strong>
      <span className="graph-destinations">{node.next ? "→ " + string(node.next) : node.yes && node.no ? "Ja → " + string(node.yes) + " · Nej → " + string(node.no) : "Slut"}</span></div>
  </li>)}</ol>;
}

function GraphEditor({ graph, setGraph }: { graph: Graph; setGraph: (value: Graph) => void }) {
  const [newType, setNewType] = useState("condition");
  function changeNode(id: string, patch: Data) {
    setGraph({ ...graph, nodes: graph.nodes.map((node) => node.id === id ? { ...node, ...patch } : node) });
  }
  function add() {
    const id = "trin-" + crypto.randomUUID().slice(0, 8);
    const next = graph.nodes.find((node) => node.type === "exit")?.id ?? "";
    const branches = { yes: next, no: next };
    const defaults: Record<string, Data> = {
      trigger: { event: "order_paid", next },
      condition: { field: "order_valid", equals: true, ...branches },
      delay: { hours: 24, next },
      wait_until_visit: { daysBefore: 1, localTime: "10:00", next },
      consent_check: { purpose: graph.category, ...branches },
      suppression_check: branches,
      holdout: { percent: 10, seed: "v1", ...branches },
      message: { content: { subject: "Ny besked", preview: "", body: "", language: "da", links: [] }, next },
      track_outcome: { outcome: "ticket_scanned", windowHours: 168, next },
      exit: { reason: "Afsluttet" },
    };
    setGraph({ ...graph, nodes: [...graph.nodes, { id, type: newType, ...defaults[newType] }] });
  }
  const input = (label: string, current: unknown, change: (value: string) => void, type = "text") =>
    <label className="field"><span>{label}</span><input type={type} value={string(current)} onChange={(event) => change(event.target.value)} /></label>;
  return <div className="content-stack">
    <div className="form-grid mobile-stack">
      {input("Forløbsnavn", graph.name, (name) => setGraph({ ...graph, name }))}
      <FieldChoices label="Formål" value={graph.category} choices={categories} onChange={(category) => setGraph({ ...graph, category, nodes: graph.nodes.map((node) => node.type === "consent_check" ? { ...node, purpose: category } : node) })} />
      <FieldChoices label="Timingmodel" value={graph.timing} choices={options(["app", "Appstyret"], ["klaviyo", "Klaviyo-styret"])} onChange={(timing) => setGraph({ ...graph, timing })} />
      <FieldChoices label="Genindtrædelse" value={string(graph.reentry.mode)} choices={options(["never", "Aldrig"], ["cooldown", "Efter ventetid"])} onChange={(mode) => setGraph({ ...graph, reentry: mode === "cooldown" ? { mode, hours: 168 } : { mode } })} />
      {graph.reentry.mode === "cooldown" && input("Genindtrædelse efter timer", graph.reentry.hours, (hours) => setGraph({ ...graph, reentry: { ...graph.reentry, hours: Number(hours) } }), "number")}
    </div>
    {graph.nodes.map((node) => <details className="flow-editor-node" key={node.id}>
      <summary>{typeLabel(node.type)} <span className="muted">{node.id}</span><ChevronRight size={15} aria-hidden /></summary>
      <div className="form-grid mobile-stack">
        {node.type === "trigger" && <FieldChoices label="Trigger-event" value={string(node.event)} choices={eventTypes} onChange={(event) => changeNode(node.id, { event })} />}
        {node.type === "condition" && <>
          <FieldChoices label="Betingelsesfelt" value={string(node.field)} choices={conditions} onChange={(field) => changeNode(node.id, { field, equals: ["product", "market", "purchase_channel"].includes(field) ? "" : true })} />
          {typeof node.equals === "boolean" ? <FieldChoices label="Skal være" value={String(node.equals)} choices={options(["true", "Ja"], ["false", "Nej"])} onChange={(value) => changeNode(node.id, { equals: value === "true" })} />
            : input("Skal være", node.equals, (equals) => changeNode(node.id, { equals }))}
        </>}
        {node.type === "delay" && <FieldChoices label="Ventemodel" value={node.anchor ? "anchored" : "relative"} choices={options(["relative", "Timer fra trinnet"], ["anchored", "Før kortudløb"])}
          onChange={(kind) => setGraph({ ...graph, nodes: graph.nodes.map((other) => other.id !== node.id ? other
            : kind === "relative" ? { id: node.id, type: node.type, next: node.next, hours: 24 } : { id: node.id, type: node.type, next: node.next, anchor: "membership_expiry", daysBefore: 7, localTime: "10:00" }) })} />}
        {node.type === "delay" && !node.anchor && input("Ventetid i timer", node.hours, (hours) => changeNode(node.id, { hours: Number(hours) }), "number")}
        {(node.type === "wait_until_visit" || node.anchor === "membership_expiry") && <>{input("Dage før", node.daysBefore, (daysBefore) => changeNode(node.id, { daysBefore: Number(daysBefore) }), "number")}{input("Lokalt tidspunkt", node.localTime, (localTime) => changeNode(node.id, { localTime }), "time")}</>}
        {node.type === "consent_check" && <FieldChoices label="Kontrollér tilladelse til" value={string(node.purpose)} choices={categories} onChange={(purpose) => changeNode(node.id, { purpose })} />}
        {node.type === "holdout" && <>{input("Holdout i procent", node.percent, (percent) => changeNode(node.id, { percent: Number(percent) }), "number")}{input("Fordelingsnøgle", node.seed, (seed) => changeNode(node.id, { seed }))}</>}
        {node.type === "message" && <MessageFields content={object(node.content)} update={(content) => changeNode(node.id, { content })} />}
        {node.type === "track_outcome" && <><FieldChoices label="Udfaldsevent" value={string(node.outcome)} choices={eventTypes} onChange={(outcome) => changeNode(node.id, { outcome })} />
          {input("Observationsvindue i timer", node.windowHours, (windowHours) => changeNode(node.id, { windowHours: Number(windowHours) }), "number")}</>}
        {node.type === "exit" && input("Afslutningsårsag", node.reason, (reason) => changeNode(node.id, { reason }))}
        {(["next", "yes", "no"] as const).filter((field) => field in node).map((field) => <FieldChoices key={field}
          label={field === "next" ? "Næste trin" : field === "yes" ? "Ved ja" : "Ved nej"} value={string(node[field])}
          choices={[{ value: "", label: "Vælg trin" }, ...graph.nodes.filter((target) => target.id !== node.id && target.type !== "trigger").map((target) => ({ value: target.id, label: typeLabel(target.type) + " · " + target.id }))]}
          onChange={(value) => changeNode(node.id, { [field]: value })} />)}
      </div>
      <button className="button small danger" onClick={() => setGraph({ ...graph, nodes: graph.nodes.filter((item) => item.id !== node.id) })}><Trash2 size={14} aria-hidden />Fjern trin</button>
    </details>)}
    <div className="form-grid"><FieldChoices label="Type til nyt trin" value={newType} choices={nodeTypes.filter(({ value }) => value !== "trigger" || !graph.nodes.some((node) => node.type === "trigger"))} onChange={setNewType} />
      <button className="button small align-end" onClick={add}><Plus size={15} aria-hidden />Tilføj trin</button></div>
  </div>;
}

function MessageFields({ content, update }: { content: Data; update: (value: Data) => void }) {
  const links = array<Data>(content.links);
  return <>
    {["subject", "preview", "language"].map((field, index) => <label className="field" key={field}><span>{["Emne", "Previewtekst", "Sprog"][index]}</span><input value={string(content[field])}
      onChange={(event) => update({ ...content, [field]: event.target.value })} /></label>)}
    <label className="field full"><span>Brødtekst</span><textarea rows={4} value={string(content.body)} onChange={(event) => update({ ...content, body: event.target.value })} /></label>
    {links.map((link, index) => <div key={index} className="form-grid full">
      <label className="field"><span>Linktekst</span><input value={string(link.label)} onChange={(event) => update({ ...content, links: links.map((item, position) => position === index ? { ...item, label: event.target.value } : item) })} /></label>
      <label className="field"><span>Linkadresse</span><input type="url" value={string(link.url)} onChange={(event) => update({ ...content, links: links.map((item, position) => position === index ? { ...item, url: event.target.value } : item) })} /></label>
      <button className="button small" onClick={() => update({ ...content, links: links.filter((_, position) => position !== index) })}>Fjern link</button>
    </div>)}
    <button className="button small align-end" onClick={() => update({ ...content, links: [...links, { label: "Læs mere", url: "https://www.akvarium.example/" }] })}><Plus size={14} aria-hidden />Tilføj link</button>
    <p className="muted full">Placeholders valideres mod den dokumenterede datakilde, før forløbet kan kompileres.</p>
  </>;
}

function FieldChoices({ label, value, onChange, choices }: { label: string; value: string; onChange: (value: string) => void; choices: Array<{ value: string; label: string }> }) {
  return <label className="field"><span>{label}</span><select value={value} onChange={(event) => onChange(event.target.value)}>
    {choices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</select></label>;
}

function FlowResult({ value }: { value: Data }) {
  const changes: Record<string, string> = {
    submitted: "Kladde eller skabelon oprettet", reconciled: "Ændringen er afstemt", verified: "Status er bekræftet",
    external_result_unknown: "Resultat afventer afstemning", retry_wait: "Genforsøg afventer", failed: "Ændringen kunne ikke gennemføres",
    in_progress: "Ændringen behandles",
  };
  if (typeof value.valid === "boolean") return <div className="content-stack">
    <Status value={value.valid ? "validated" : "error"} label={value.valid ? "Grafen er valideret" : "Grafen kan ikke bruges"} />
    {array<string>(value.errors).map((issue) => <p className="notice fault" key={issue}>{issue}</p>)}
  </div>;
  if (typeof value.ok === "boolean") {
    const bindings = array<Data>(value.bindings);
    const issues = array<string>(value.issues);
    const warnings = array<string>(value.warnings);
    return <div className="content-stack">
      <div className="status-row">
        <Status value={!value.ok ? "error" : value.canDeploy ? "validated" : "pending"}
          label={!value.ok ? "Kompilering afvist" : value.canDeploy ? "Definition klar til kladde" : "Definition afventer bindingsoplysninger"} />
        {value.revision ? <span className="muted">Revision {string(value.revision)}</span> : null}
      </div>
      {issues.map((issue) => <p className="notice attention" key={issue}>{issue}</p>)}
      {warnings.map((warning) => <p className="notice attention" key={warning}>{warning}</p>)}
      {bindings.length > 0 && <p className="muted">Appen styrer timing og betingelser. Klaviyo behandler den valgte meddelelse.</p>}
      {value.payload ? <details className="disclosure"><summary>Vis flowdefinition</summary><Details data={value.payload} /></details> : null}
      {value.templatePayload ? <details className="disclosure"><summary>Vis mailskabelon</summary><Details data={value.templatePayload} /></details> : null}
    </div>;
  }
  const state = string(value.state);
  return <div className="content-stack">
    {state && <Status value={state} label={changes[state] ?? state} />}
    {state === "external_result_unknown" && <p className="notice attention">Brug Afstem ændring eller Afstem kladdestatus for at kontrollere, hvad Klaviyo har registreret.</p>}
    <Definition values={[
      ...(value.providerId ? [{ label: "Provider-id", value: string(value.providerId) }] : []),
      ...(value.providerStatus ? [{ label: "Providerstatus", value: string(value.providerStatus) }] : []),
      ...(value.fixture === true ? [{ label: "Miljø", value: "Testforbindelse" }] : []),
    ]} />
  </div>;
}

function Simulation({ value }: { value: Data }) {
  const amount = object(value.summary);
  const runs = array<Data>(value.runs);
  const failures = array<string>(value.errors);
  return <div className="content-stack">
    <div className="status-row"><Status value={value.valid ? "validated" : "error"} label={value.valid ? "Simulation gennemført" : "Simulation afvist"} /></div>
    {failures.map((error) => <p key={error} className="notice fault"><CircleAlert size={15} aria-hidden />{error}</p>)}
    {Boolean(value.valid) && <Definition values={[
      { label: "Udløst", value: count(amount.triggered) }, { label: "Afventer", value: count(amount.waiting) },
      { label: "Ekskluderet", value: count(amount.excluded) }, { label: "Kvalificeret", value: count(amount.eligible) },
    ]} />}
    {runs.map((run, index) => <details className="disclosure" open={index === 0} key={string(run.id, String(index))}>
      <summary>Forløb {index + 1} · {string(run.state)}</summary>
      <ol className="simulation-steps">{array<Data>(run.steps).map((step, position) => <li key={position}><strong>{typeLabel(step.type)}</strong>
        <span>{string(step.reason)}</span><span className="muted">{dateText(step.at)}{step.dueAt ? " · forfalder " + dateText(step.dueAt) : ""}</span>
      </li>)}</ol>
    </details>)}
    {array(value.excludedEvents).length > 0 && <details className="disclosure"><summary>Fravalgte hændelser</summary><Details data={value.excludedEvents} /></details>}
  </div>;
}
