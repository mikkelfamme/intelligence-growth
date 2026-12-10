"use client";

import { CircleCheck, RotateCw } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { ApiError, array, dateText, object, request, rows, string, useLoad, type Collection, type Entry } from "../api";
import { Definition, Fault, Loading, Status } from "../primitives";
import { useWorkspace } from "../workspace";

type ChangeKind = "budget" | "exclude_audience";
type ChangeStep = "preview" | "validate" | "activate" | "reconcile";

const states: Record<string, { label: string; color: string }> = {
  prepared: { label: "Forberedt kladde", color: "draft" },
  validated: { label: "Valideret", color: "ok" },
  submitting: { label: "Afventer afstemning", color: "partial" },
  external_result_unknown: { label: "Eksternt resultat ukendt", color: "partial" },
  target_state_observed: { label: "Afstemt med udbyder", color: "ok" },
  rejected: { label: "Afvist", color: "error" },
};
const pending: Record<ChangeStep, string> = {
  preview: "Forbereder kladde",
  validate: "Validerer præcis ændring",
  activate: "Afventer aktiveringskvittering",
  reconcile: "Afstemmer status",
};

const uncertainCodes = new Set(["network_error", "external_result_unknown", "source_timeout", "source_unavailable"]);

export function GoogleChange({ entry }: { entry: Entry }) {
  const heading = useId();
  const { mode } = useWorkspace();
  const demonstration = mode === "demo" || mode === "test";
  const config = object(entry.data.config);
  const accounts = demonstration ? ["0000000001"] : array<string>(config.googleAccounts);
  const path = `/connections/${entry.id}/changes`;
  const history = useLoad<Collection>(path);
  const saved = rows(history.data);
  const [kind, setKind] = useState<ChangeKind>("budget");
  const [accountId, setAccountId] = useState(accounts[0] ?? "");
  const [campaignId, setCampaignId] = useState(demonstration ? "25" : "");
  const [amount, setAmount] = useState(demonstration ? "120,50" : "");
  const [userListId, setUserListId] = useState("");
  const [draft, setDraft] = useState<Entry>();
  const [approvedVersion, setApprovedVersion] = useState("");
  const [operation, setOperation] = useState<ChangeStep>();
  const [error, setError] = useState<Error>();
  const [uncertain, setUncertain] = useState<{ id: string; version: number }>();
  const [loadingStatus, setLoadingStatus] = useState(false);
  const inFlight = useRef(false);
  const previewKey = useRef<{ payload: string; key: string }>(null);

  const stored = saved.find((row) => row.id === draft?.id);
  const change = stored && draft && stored.version > draft.version ? stored : draft;
  const state = string(change?.data.state);
  const approvalKey = change ? `${change.id}:${change.version}` : "";
  const approved = Boolean(approvalKey && approvedVersion === approvalKey);
  const fixture = change?.data.fixture === true;
  const status = state === "target_state_observed" && fixture
    ? { label: "Demokvittering gemt", color: "ok" }
    : states[state];
  const prepared = object(change?.data.prepared);
  const description = object(prepared.diff);
  const campaign = object(prepared.campaign);
  const changeDetails = object(change?.data.change);
  const submitted = state === "submitting" || state === "external_result_unknown";
  const uncertainThis = uncertain?.id === change?.id && Boolean(uncertain);

  async function send(step: ChangeStep, body: unknown, key?: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setOperation(step);
    setError(undefined);
    try {
      const response = await request<Entry>(`${path}/${step}`, { method: "POST", body, key });
      setDraft(response.data);
      setApprovedVersion("");
      if (uncertain?.id === response.data.id) setUncertain(undefined);
      history.reload();
    } catch (cause) {
      const failure = cause instanceof Error ? cause : new Error("Handlingen kunne ikke gennemføres.");
      const unconfirmed = failure instanceof ApiError && (failure.status >= 500 || uncertainCodes.has(failure.code));
      if (step === "activate" && change && unconfirmed) {
        setUncertain({ id: change.id, version: change.version });
        setApprovedVersion("");
      } else {
        setError(failure);
        history.reload();
      }
    } finally {
      setOperation(undefined);
      inFlight.current = false;
    }
  }

  function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const change = {
      kind, accountId: accountId.trim(), campaignId: campaignId.trim(),
      ...(kind === "budget" ? { amount: amount.trim().replace(",", ".") } : { userListId: userListId.trim() }),
    };
    const body = { change };
    const payload = JSON.stringify(body);
    if (previewKey.current?.payload !== payload) previewKey.current = { payload, key: crypto.randomUUID() };
    void send("preview", body, previewKey.current.key);
  }

  function review(step: Exclude<ChangeStep, "preview">) {
    if (!change || (step !== "reconcile" && !approved)) return;
    void send(step, { id: change.id, version: change.version, digest: change.data.digest, acknowledge: true });
  }

  async function readStatus() {
    if (!uncertain || inFlight.current) return;
    inFlight.current = true;
    setLoadingStatus(true);
    setError(undefined);
    try {
      const response = await request<Collection>(path);
      const current = rows(response.data).find((row) => row.id === uncertain.id);
      if (current && current.version > uncertain.version) {
        setDraft(current);
        setUncertain(undefined);
      }
      history.reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error("Ændringsstatus kunne ikke hentes."));
    } finally {
      setLoadingStatus(false);
      inFlight.current = false;
    }
  }

  function selectDraft(id: string) {
    setDraft(saved.find((row) => row.id === id));
    setApprovedVersion("");
    setError(undefined);
  }

  return (
    <section className="content-stack" aria-labelledby={heading}>
      <h3 id={heading}>Google Ads-ændringer</h3>
      {demonstration && <p className="muted">Demotilstanden bruger en fiktiv kampagne og gemmer lokale kvitteringer.</p>}
      <form className="form" onSubmit={preview}>
        <div className="form-grid mobile-stack">
          <label className="field"><span>Ændringstype</span><select value={kind} onChange={(event) => setKind(event.target.value as ChangeKind)}>
            <option value="budget">Ændr dagsbudget</option><option value="exclude_audience">Ekskludér en eksisterende målgruppe</option>
          </select></label>
          {accounts.length > 0
            ? <label className="field"><span>Google Ads-konto</span><select value={accountId} required onChange={(event) => setAccountId(event.target.value)}>
              {accounts.map((account) => <option value={account} key={account}>{account}</option>)}
            </select></label>
            : <label className="field"><span>Google Ads-konto</span><input inputMode="numeric" pattern="[0-9]{10}" value={accountId} required onChange={(event) => setAccountId(event.target.value)} /></label>}
          <label className="field"><span>Kampagne-id</span><input value={campaignId} onChange={(event) => setCampaignId(event.target.value)} pattern="[0-9]{1,20}" inputMode="numeric" required /></label>
          {kind === "budget"
            ? <label className="field"><span>Nyt dagsbudget i kontovaluta</span><input value={amount} onChange={(event) => setAmount(event.target.value)} pattern="[0-9]{1,12}([,.][0-9]{1,6})?" inputMode="decimal" required /></label>
            : <label className="field"><span>Id for eksisterende Google Ads-liste</span><input value={userListId} onChange={(event) => setUserListId(event.target.value)} pattern="[0-9]{1,20}" inputMode="numeric" required /></label>}
        </div>
        <div><button type="submit" className="button" disabled={Boolean(operation || loadingStatus || uncertain)}><CircleCheck size={15} aria-hidden />Forhåndsvis Ads-ændring</button></div>
      </form>
      {saved.length > 0 && <label className="field"><span>Gemte Ads-ændringer</span><select value={change?.id ?? ""} onChange={(event) => selectDraft(event.target.value)} disabled={Boolean(operation || loadingStatus || uncertain)}>
        <option value="">Vælg kladde</option>
        {saved.map((row) => <option value={row.id} key={row.id}>{string(row.data.name)} · {row.data.fixture === true && row.data.state === "target_state_observed" ? "Demokvittering gemt" : states[string(row.data.state)]?.label ?? "Gemt"} · {dateText(row.updatedAt)} · {row.id.slice(0, 8)}</option>)}
      </select></label>}
      {history.error && !error && <Fault error={history.error} retry={history.reload} />}
      <div aria-live="polite">
        {operation && <Loading>{pending[operation]}…</Loading>}
        {loadingStatus && <Loading>Henter gemt aktiveringsstatus…</Loading>}
        {error && <Fault error={error} />}
        {uncertainThis && !submitted && <div className="notice attention"><div className="content-stack">
          <p>Aktiveringens kvittering mangler. Hent den gemte status før afstemning.</p>
          <div><button type="button" className="button" onClick={readStatus} disabled={loadingStatus}><RotateCw size={15} aria-hidden />Hent aktiveringsstatus</button></div>
        </div></div>}
      </div>
      {change && <div className="content-stack">
        <div className="status-row">
          {status && <Status value={status.color} label={status.label} />}
          <span className="muted">Version {change.version}{fixture ? " · Demonstrationsdata" : ""}</span>
        </div>
        <Definition values={[
          { label: "Konto", value: string(changeDetails.accountId) },
          { label: "Kampagne", value: string(campaign.name, string(changeDetails.campaignId)) },
          ...(description.before !== undefined ? [
            { label: "Nuværende dagsbudget", value: `${string(description.before).replace(".", ",")} ${string(description.currency)}` },
            { label: "Foreslået dagsbudget", value: `${string(description.after).replace(".", ",")} ${string(description.currency)}` },
          ] : [{ label: "Liste til eksklusion", value: string(changeDetails.userListId) }]),
        ]} />
        <details className="disclosure">
          <summary>Se den præcise anmodning og ændrings-id</summary>
          <pre style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{JSON.stringify({
            endpoint: prepared.endpoint, apiVersion: prepared.apiVersion, payload: prepared.payload, digest: change.data.digest,
          }, null, 2)}</pre>
        </details>
        {submitted && <div className="notice attention content-stack">
          <p>Afstem den forberedte ændring med den aktuelle status, før du går videre.</p>
          <div><button className="button" type="button" disabled={Boolean(operation || loadingStatus)} onClick={() => review("reconcile")}><RotateCw size={15} aria-hidden />Afstem Google Ads-status</button></div>
        </div>}
        {!uncertainThis && (state === "prepared" || state === "validated") && <>
          <label className="field field-checkbox"><input type="checkbox" checked={approved} onChange={(event) => setApprovedVersion(event.target.checked ? approvalKey : "")} />
            {state === "prepared" ? "Jeg har gennemgået denne ændring." : "Jeg godkender aktivering af denne version."}</label>
          <div><button className="button primary" type="button" disabled={!approved || Boolean(operation || loadingStatus)} onClick={() => review(state === "prepared" ? "validate" : "activate")}>
            {state === "prepared" ? "Validér kladde" : fixture ? "Aktivér i demo" : "Aktivér godkendt ændring"}
          </button></div>
        </>}
        {typeof object(change.data.receipt).checkedAt === "string" && <p className="muted">Kvittering registreret {dateText(object(change.data.receipt).checkedAt)}.</p>}
      </div>}
    </section>
  );
}
