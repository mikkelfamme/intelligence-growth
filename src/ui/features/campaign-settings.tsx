"use client";

import { Archive, Pencil, Plus, Save } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { object, request, rows, string, title, useLoad, type Collection, type Entry } from "../api";
import { Card, Drawer, Fault, Loading, Status } from "../primitives";
import { RecordEditor, RecordHistory, type InputField } from "../records";
import { useUnsaved } from "../workspace";
import { campaignAccounts, campaignChannels, campaignRoleLabel, countries, optionLabel, templateDefaults, templates } from "./campaign-data";
import { campaignDraft, CampaignFields, campaignPayload } from "./campaign-fields";

type Account = ReturnType<typeof campaignAccounts>[number];
type SettingsEditor = { kind: "template"; entry?: Entry } | { kind: "account"; account: Account };

const accountFields: InputField[] = [
  { name: "name", label: "Navn i kampagnelisten", required: true },
  { name: "accountId", label: "Google Ads-konto-id", required: true, help: "Brug kunde-id'et for selve annoncekontoen, fx 123-456-7890." },
];

export function CampaignSettings() {
  const settings = useLoad<Collection>("/settings");
  const [showArchived, setShowArchived] = useState(false);
  const archived = useLoad<Collection>(showArchived ? "/settings?archived=true" : null);
  const [editor, setEditor] = useState<SettingsEditor>();
  const [feedback, setFeedback] = useState("");
  const entries = rows(settings.data);
  const accounts = campaignAccounts(entries);
  const activeTemplates = templates(entries);
  const disabledTemplates = rows(archived.data).filter(({ data, archivedAt }) => data.kind === "campaign_template" && archivedAt);
  const selection = editor?.kind === "template" ? editor.entry : undefined;
  const currentAccount = editor?.kind === "account" ? editor.account : undefined;
  const caption = editor?.kind === "account" ? `Tilpas ${editor.account.label}` : selection ? title(selection) : "Opret kampagneskabelon";

  function saved(entry: Entry) {
    setEditor(entry.data.kind === "campaign_account" ? { kind: "account", account: campaignAccounts([entry]).find(({ key }) => key === entry.data.accountKey)! } : { kind: "template", entry });
    setFeedback(entry.data.kind === "campaign_template" ? "Skabelonen er gemt." : "Google Ads-kontoen er opdateret.");
    settings.reload();
    archived.reload();
  }
  function launch(next: SettingsEditor) {
    setFeedback("");
    setEditor(next);
  }
  function close() {
    if (document.querySelector('.dialog [data-unsaved="true"]') && !window.confirm("Der er ugemte ændringer. Luk alligevel?")) return;
    setEditor(undefined);
  }

  return <div className="content-stack campaign-settings" id="campaign-templates">
    {settings.error && <Fault error={settings.error} retry={settings.reload} />}
    <div className="panel-grid">
      <Card title="Kampagneskabeloner" subtitle="Gem de valg, du ofte bruger, og vælg dem ved oprettelse af en kampagne."
        action={<button className="button small" onClick={() => launch({ kind: "template" })}><Plus size={15} aria-hidden />Ny skabelon</button>}>
        {settings.loading && !settings.data ? <Loading /> : activeTemplates.length ? <ul className="campaign-setting-list">
          {activeTemplates.map((entry) => {
            const data = object(entry.data.defaults);
            const parts = [data.channel === "other" ? string(data.otherChannel) : optionLabel(data.channel, campaignChannels, ""),
              optionLabel(data.market, countries, ""), campaignRoleLabel(data.primary)].filter(Boolean);
            return <li key={entry.id}><button className="text-button" onClick={() => launch({ kind: "template", entry })}>
              <span><strong>{title(entry)}</strong><small>{parts.join(" · ")}</small></span><Pencil size={15} aria-hidden /></button></li>;
          })}
        </ul> : <p className="muted">Opret en skabelon til fx Google B2C på Sjælland eller TV2 Play via UTM.</p>}
        <button className="text-button campaign-settings-archive" onClick={() => setShowArchived(!showArchived)} aria-expanded={showArchived}><Archive size={14} aria-hidden />{showArchived ? "Skjul arkiverede skabeloner" : "Vis arkiverede skabeloner"}</button>
        {showArchived && (archived.error ? <Fault error={archived.error} retry={archived.reload} /> : archived.loading && !archived.data ? <Loading /> : disabledTemplates.length ?
          <ul className="campaign-setting-list">{disabledTemplates.map((entry) => <li key={entry.id}><button className="text-button" onClick={() => launch({ kind: "template", entry })}>{title(entry)}</button></li>)}</ul> :
          <p className="muted">Ingen arkiverede kampagneskabeloner.</p>)}
      </Card>
      <Card title="Google Ads-konti" subtitle="Kontiene bruges til at matche importerede målinger og filtrere kampagner.">
        <ul className="campaign-setting-list">{accounts.map((account) => <li key={account.key}>
          <button className="text-button" onClick={() => launch({ kind: "account", account })}>
            <span><strong>{account.label}</strong><small>{account.value}</small></span><Pencil size={15} aria-hidden />
          </button></li>)}</ul>
      </Card>
    </div>
    <Drawer open={Boolean(editor)} onOpenChange={(show) => { if (!show) close(); }} title={caption}>
      {editor?.kind === "template" && <div className="content-stack">
        {selection?.archivedAt ? <Status value="archived" /> : <TemplateEditor key={selection ? `${selection.id}:${selection.version}` : "new"} entry={selection} settings={entries} onSaved={saved} />}
        {selection && <RecordHistory route="/settings" entry={selection} onChange={saved} />}
      </div>}
      {currentAccount && <RecordEditor key={`${currentAccount.key}:${currentAccount.entry?.version ?? 0}`} route="/settings" entry={currentAccount.entry}
        fields={accountFields} initial={{ name: currentAccount.label, accountId: currentAccount.value }}
        transform={(data) => ({ ...data, kind: "campaign_account", accountKey: currentAccount.key, accountId: string(data.accountId).trim().replaceAll(/[-\s]/g, "") })}
        onSaved={saved} />}
      {feedback && <p className="notice success campaign-settings-archive" role="status">{feedback}</p>}
    </Drawer>
  </div>;
}

function TemplateEditor({ entry, settings, onSaved }: { entry?: Entry; settings: Entry[]; onSaved: (entry: Entry) => void }) {
  const [original] = useState(() => campaignDraft(entry ? { ...templateDefaults(entry, settings), name: title(entry) } : undefined));
  const [draft, setDraft] = useState(original);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error>();
  const mutation = useRef<{ json: string; key: string } | null>(null);
  const dirty = JSON.stringify(original) !== JSON.stringify(draft);
  useUnsaved(dirty);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const data = campaignPayload(draft, settings, true);
      const body = entry ? { version: entry.version, data } : { data };
      const json = JSON.stringify(body);
      if (mutation.current?.json !== json) mutation.current = { json, key: crypto.randomUUID() };
      const result = await request<Entry>(entry ? "/settings/" + entry.id : "/settings", {
        method: entry ? "PATCH" : "POST", body, key: mutation.current.key,
      });
      onSaved(result.data);
    } catch (caught) { setError(caught instanceof Error ? caught : new Error("Skabelonen kunne ikke gemmes.")); }
    finally { setBusy(false); }
  }
  return <form className="form" onSubmit={(event) => void save(event)} data-unsaved={dirty}>
    <CampaignFields draft={draft} onChange={setDraft} settings={settings} template />
    {error && <Fault error={error} />}
    <div className="form-footer"><button className="button primary" type="submit" disabled={busy}><Save size={15} aria-hidden />{busy ? "Gemmer…" : "Gem skabelon"}</button></div>
  </form>;
}
