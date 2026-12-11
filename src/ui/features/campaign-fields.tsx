"use client";

import Link from "next/link";
import Decimal from "decimal.js";
import { Link2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { array, object, string, type Data, type Entry } from "../api";
import type { Choice } from "../records";
import { useWorkspace } from "../workspace";
import {
  campaignAccounts, campaignChannels, campaignRoleLabel, campaignSource, campaignStatuses, categoryOptions,
  channelValue, countries, funnelSteps, mergeChoices, periodRegions, products, sourceOptions, templates, withCurrent,
} from "./campaign-data";
import "./campaigns.css";

export type CampaignDraft = {
  name: string;
  tracking: "ads" | "utm";
  channel: string;
  otherChannel: string;
  source: string;
  accountId: string;
  externalId: string;
  market: string;
  region: string;
  product: string;
  primary: string;
  secondary: string[];
  weights: Record<string, string> | null;
  validFrom: string;
  validTo: string;
  status: string;
  following: boolean;
  brand: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
};

const knownRoles = funnelSteps.map(({ value }) => String(value));

export function campaignDraft(data: Data = {}): CampaignDraft {
  const source = string(data.source);
  const channel = data.channel || data.source ? channelValue(data.channel, source) : "google";
  const tracking = data.tracking === "utm" || source === "ga4" && Boolean(data.utmCampaign) ? "utm" : "ads";
  const primary = knownRoles.includes(string(data.primary)) ? string(data.primary) : "";
  const storedWeights: Record<string, string> = Object.fromEntries(
    Array.isArray(data.weights)
      ? array<Data>(data.weights).map(({ role, percent }) => [string(role), string(percent)])
      : Object.entries(object(data.weights)).map(([role, percent]) => [role, string(percent)]),
  );
  const secondary = knownRoles.filter((role) => role !== primary && (array<string>(data.secondary).includes(role) || Object.hasOwn(storedWeights, role)));
  return {
    name: string(data.name), tracking, channel, otherChannel: string(data.otherChannel, channel === "other" && data.channel !== "other" ? string(data.channel) : ""),
    source: source || campaignSource(channel, tracking), accountId: string(data.accountId), externalId: string(data.externalId),
    market: string(data.market), region: string(data.region), product: string(data.product), primary, secondary,
    weights: Object.keys(storedWeights).length ? Object.fromEntries([primary, ...secondary].filter(Boolean).map((role) => [role, storedWeights[role] ?? "0"])) : null,
    validFrom: string(data.validFrom ?? data.from), validTo: string(data.validTo ?? data.to),
    status: string(data.status, "planned"), following: data.following === true,
    brand: string(data.brand) === "non-brand" ? "non_brand" : string(data.brand),
    utmSource: string(data.utmSource), utmMedium: string(data.utmMedium), utmCampaign: string(data.utmCampaign),
  };
}

function allocatedRoles(draft: CampaignDraft) {
  return [draft.primary, ...draft.secondary].filter(Boolean);
}

function percentageTotal(draft: CampaignDraft) {
  const values = allocatedRoles(draft).map((role) => draft.weights?.[role]?.replace(",", ".") ?? "");
  if (values.some((value) => !/^\d{1,3}(?:\.\d{1,8})?$/.test(value))) return null;
  return values.reduce((total, value) => total.plus(new Decimal(value)), new Decimal(0));
}

export function campaignPayload(draft: CampaignDraft, settings: Entry[], template = false): Data {
  const optional = (value: string) => value.trim() || null;
  if (!optional(draft.name)) throw new Error(template ? "Giv skabelonen et navn." : "Giv kampagnen et navn.");
  if (draft.channel === "other" && !optional(draft.otherChannel)) throw new Error("Skriv navnet på kanalen ved Andet.");
  if (draft.validTo && draft.validFrom && draft.validTo < draft.validFrom) throw new Error("Slutdatoen skal ligge på eller efter startdatoen.");
  if (!template && draft.tracking === "utm" && ![draft.utmSource, draft.utmMedium, draft.utmCampaign].every((value) => optional(value))) {
    throw new Error("Udfyld utm_source, utm_medium og utm_campaign fra det link, du vil måle.");
  }
  if (!draft.primary && (template || draft.status === "active")) throw new Error("Vælg kampagnens primære formål.");
  const weights = draft.tracking === "ads" && draft.weights && draft.secondary.length ? draft.weights : null;
  if (weights && !percentageTotal(draft)?.equals(100)) throw new Error("Fordel forbruget på i alt 100 %.");
  const allocation = weights ? allocatedRoles(draft).map((role) => ({ role, percent: weights[role].replace(",", ".") })) : null;
  const shared = {
    tracking: draft.tracking, channel: draft.channel, otherChannel: draft.channel === "other" ? optional(draft.otherChannel) : null,
    source: draft.tracking === "utm" ? "ga4" : draft.source, accountId: draft.tracking === "utm" ? null : optional(draft.accountId),
    market: optional(draft.market), region: optional(draft.region), product: optional(draft.product), primary: optional(draft.primary),
    secondary: draft.secondary, weights: allocation,
    utmSource: draft.tracking === "utm" ? optional(draft.utmSource) : null,
    utmMedium: draft.tracking === "utm" ? optional(draft.utmMedium) : null,
    utmCampaign: draft.tracking === "utm" ? optional(draft.utmCampaign) : null,
  };
  if (template) {
    const accountKey = campaignAccounts(settings).find(({ value }) => value === shared.accountId)?.key;
    return { name: draft.name.trim(), kind: "campaign_template", defaults: { ...shared, ...(accountKey ? { accountKey } : {}) } };
  }
  return {
    ...shared, name: draft.name.trim(), ...(draft.status ? { status: draft.status } : {}), following: draft.following,
    externalId: draft.tracking === "utm" ? null : optional(draft.externalId),
    validFrom: optional(draft.validFrom), validTo: optional(draft.validTo), brand: optional(draft.brand),
    origin: "manual", confirmed: Boolean(draft.primary),
  };
}

export function CampaignFields({ draft, onChange, settings, template = false }: {
  draft: CampaignDraft; onChange: (value: CampaignDraft) => void; settings: Entry[]; template?: boolean;
}) {
  const { href, mode } = useWorkspace();
  const [link, setLink] = useState("");
  const [linkError, setLinkError] = useState("");
  const regionList = useId();
  const utm = draft.tracking === "utm";
  const showAccount = draft.channel === "google" && !utm && draft.source === "google_ads";
  const accounts = withCurrent(mergeChoices(campaignAccounts(settings), mode === "demo" && draft.accountId === "demo-search"
    ? [{ value: "demo-search", label: "B2C · demodata" }] : []), draft.accountId);
  const suggestedRegions = mergeChoices(
    periodRegions.map((value) => ({ value, label: value })),
    templates(settings).flatMap(({ data }) => {
      const value = string(object(data.defaults).region);
      return value ? [{ value, label: value }] : [];
    }),
  );
  const change = (updates: Partial<CampaignDraft>) => onChange({ ...draft, ...updates });

  function setChannel(channel: string) {
    change({ channel, otherChannel: channel === "other" ? draft.otherChannel : "", accountId: "", externalId: "", source: campaignSource(channel, draft.tracking) });
  }

  function setTracking(value: string) {
    const tracking = value === "utm" ? "utm" : "ads";
    change({ tracking, source: campaignSource(draft.channel, tracking), accountId: "", externalId: "" });
  }

  function readLink() {
    setLinkError("");
    try {
      const url = new URL(link.trim());
      if (!["https:", "http:"].includes(url.protocol)) throw new Error("Indsæt et almindeligt web-link.");
      const utmSource = url.searchParams.get("utm_source")?.trim();
      const utmMedium = url.searchParams.get("utm_medium")?.trim();
      const utmCampaign = url.searchParams.get("utm_campaign")?.trim();
      if (!utmSource || !utmMedium || !utmCampaign) throw new Error("Linket skal indeholde utm_source, utm_medium og utm_campaign.");
      change({ utmSource, utmMedium, utmCampaign });
      setLink("");
    } catch (error) {
      setLinkError(error instanceof TypeError ? "Indsæt hele linket, inklusive https://." : (error as Error).message);
    }
  }

  return <div className="campaign-field-stack">
    <div className="form-grid mobile-stack">
      <CampaignInput label={template ? "Skabelonnavn" : "Kampagnenavn"} value={draft.name} onChange={(name) => change({ name })} maxLength={200} required full />
      <CampaignSelect label="Kanal" value={draft.channel} choices={campaignChannels} onChange={setChannel} />
      <CampaignSelect label="Hvad vil du følge?" value={draft.tracking} choices={[{ value: "ads", label: "Digital annoncekampagne" }, { value: "utm", label: "Trafik via UTM-link eller QR" }]}
        onChange={setTracking} help="Vælg UTM eller QR, når du vil måle trafikken fra fx TV2 Play eller et link i trykt materiale." />
      {draft.channel === "other" && <CampaignInput label="Kanalnavn" value={draft.otherChannel} onChange={(otherChannel) => change({ otherChannel })} placeholder="Fx TV2 Play" maxLength={100} required full />}
      <CampaignSelect label="Kilde" value={draft.source} choices={sourceOptions(draft.channel, draft.tracking, draft.source)}
        onChange={(source) => change({ source, accountId: draft.source === source ? draft.accountId : "", externalId: draft.source === source ? draft.externalId : "" })}
        help="Herfra henter appen kampagnens tal. Vælg f.eks. Google Ads for annonceforbrug og klik." />
      {showAccount && <CampaignSelect label="Google Ads-konto" value={draft.accountId} choices={accounts} empty="Vælg konto" onChange={(accountId) => change({ accountId })}
        help="Vælg en af de konfigurerede Google Ads-konti. Navne og id'er kan tilpasses i Indstillinger." />}
      {!template && !utm && <CampaignInput label="Eksternt kampagne-id" value={draft.externalId} onChange={(externalId) => change({ externalId })} maxLength={200}
        help="Kampagnens id hos annonceplatformen. Brug det til at knytte registreringen til de importerede målinger. Kan udfyldes senere." />}
    </div>
    {utm && <div className="campaign-field-section">
      <div className="campaign-field-heading"><h3>UTM-måling</h3><p>Brug de samme værdier som i linket eller QR-koden. GA4-tallene knyttes til kampagnen, når alle tre værdier matcher.</p></div>
      <div className="form-grid mobile-stack">
        {!template && <div className="campaign-utm-link full">
          <CampaignInput label="Indsæt UTM-link" value={link} onChange={setLink} placeholder="https://www.akvarium.example/…?utm_source=…" maxLength={2500} />
          <button className="button" type="button" disabled={!link.trim()} onClick={readLink}><Link2 size={15} aria-hidden />Brug værdier fra link</button>
          {linkError && <span className="field-error" role="alert">{linkError}</span>}
        </div>}
        <CampaignInput label="utm_source" value={draft.utmSource} onChange={(utmSource) => change({ utmSource })} placeholder="Fx tv2_play" maxLength={200} required={!template} />
        <CampaignInput label="utm_medium" value={draft.utmMedium} onChange={(utmMedium) => change({ utmMedium })} placeholder="Fx streaming eller qr" maxLength={200} required={!template} />
        <CampaignInput label="utm_campaign" value={draft.utmCampaign} onChange={(utmCampaign) => change({ utmCampaign })} placeholder="Fx vinterferie" maxLength={200} required={!template} full />
      </div>
      {!template && <Link className="text-button" href={href("/connections", { import: "ga4_utm" })}>Opsæt eller importér GA4 UTM-data</Link>}
    </div>}
    <div className="campaign-field-section">
      <div className="form-grid mobile-stack">
        <CampaignSelect label="Produkt" value={draft.product} choices={withCurrent(mergeChoices(categoryOptions(settings, "product"), products), draft.product)}
          empty="Vælg produkt" onChange={(product) => change({ product })} />
        <CampaignSelect label="Marked (land)" value={draft.market} choices={withCurrent(mergeChoices(categoryOptions(settings, "market"), countries), draft.market)}
          empty="Vælg land" onChange={(market) => change({ market, region: market === draft.market ? draft.region : "" })} />
        <CampaignInput label="Område" value={draft.region} onChange={(region) => change({ region })} list={regionList} placeholder="Fx Sjælland eller Hovedstaden" maxLength={160} />
        <datalist id={regionList}>{suggestedRegions.map(({ value }) => <option key={value} value={value} />)}</datalist>
        {!template && <CampaignSelect label="Status" value={draft.status} choices={campaignStatuses} empty={!draft.status ? "Udledt af datakilden" : undefined} onChange={(status) => change({ status })}
          help="Status bruges i dit kampagneoverblik." />}
      </div>
    </div>
    <div className="campaign-field-section">
      <CampaignSelect label="Primært formål" value={draft.primary} choices={funnelSteps} empty="Vælg kampagnens formål" required={template || draft.status === "active"}
        onChange={(primary) => change({ primary, secondary: draft.secondary.filter((value) => value !== primary), weights: null })}
        help={funnelSteps.find(({ value }) => value === draft.primary)?.task ?? "Det primære formål bestemmer, hvor kampagnen vises i Funnel."} />
      {draft.primary && <PurposeAllocation draft={draft} change={change} />}
    </div>
    {!template && <>
      <details className="disclosure"><summary>Datoer og annoncegruppering</summary>
        <div className="form-grid mobile-stack">
          <CampaignInput label="Startdato" type="date" value={draft.validFrom} onChange={(validFrom) => change({ validFrom })} />
          <CampaignInput label="Slutdato" type="date" value={draft.validTo} onChange={(validTo) => change({ validTo })} />
          {!utm && <CampaignSelect label="Brandgruppering" value={draft.brand} choices={[{ value: "brand", label: "Brand" }, { value: "non_brand", label: "Non-brand" }, { value: "unknown", label: "Ukendt" }]}
            empty="Vælg gruppering" onChange={(brand) => change({ brand })} />}
        </div>
      </details>
      <label className="field field-checkbox"><input type="checkbox" checked={draft.following} onChange={(event) => change({ following: event.target.checked })} />Følg på Mit overblik</label>
    </>}
  </div>;
}

function PurposeAllocation({ draft, change }: { draft: CampaignDraft; change: (updates: Partial<CampaignDraft>) => void }) {
  const total = draft.weights ? percentageTotal(draft) : null;
  function toggleSecondary(value: string, selected: boolean) {
    const secondary = selected ? [...draft.secondary, value] : draft.secondary.filter((item) => item !== value);
    change({ secondary, weights: null });
  }
  return <details className="disclosure" open={draft.secondary.length ? true : undefined}>
    <summary>Flere formål</summary>
    <fieldset className="choice-list">
      <legend>Andre formål kampagnen også har</legend>
      {funnelSteps.filter(({ value }) => value !== draft.primary).map(({ value, label }) => <label key={value}>
        <input type="checkbox" checked={draft.secondary.includes(value)} onChange={(event) => toggleSecondary(value, event.target.checked)} />{label}
      </label>)}
    </fieldset>
    {draft.secondary.length > 0 && draft.tracking === "ads" && <>
      <p className="field-help">{draft.weights ? "Fordel det samme kampagneforbrug mellem de valgte trin." : `Hele forbruget vises på ${campaignRoleLabel(draft.primary).toLocaleLowerCase("da-DK")}. Du kan fordele det mellem flere trin.`}</p>
      <label className="field field-checkbox"><input type="checkbox" checked={Boolean(draft.weights)} onChange={(event) => change({
        weights: event.target.checked ? Object.fromEntries(allocatedRoles(draft).map((role) => [role, role === draft.primary ? "100" : "0"])) : null,
      })} />Fordel forbrug mellem de valgte trin</label>
      {draft.weights && <div className="form-grid campaign-allocation">
        {allocatedRoles(draft).map((role) => <CampaignInput key={role} label={campaignRoleLabel(role) + " (%)"} value={draft.weights?.[role] ?? ""}
          onChange={(percent) => change({ weights: { ...draft.weights, [role]: percent } })} inputMode="decimal" maxLength={12} required />)}
        <p className={`full ${total?.equals(100) ? "field-help" : "field-error"}`} role="status">{total ? `Fordelt ${total.toString().replace(".", ",")} af 100 %` : "Angiv en procent for hvert valgt trin."}</p>
      </div>}
    </>}
  </details>;
}

type FieldProps = {
  label: string; value: string; onChange: (value: string) => void; help?: string; required?: boolean; full?: boolean;
};

function LabeledField({ label, help, full, children }: Pick<FieldProps, "label" | "help" | "full"> & { children: (id: string, helpId?: string) => ReactNode }) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  return <div className={`field${full ? " full" : ""}`}>
    <label htmlFor={id}>{label}</label>{children(id, helpId)}{help && <span id={helpId} className="field-help">{help}</span>}
  </div>;
}

export function CampaignInput({ label, value, onChange, help, full, ...input }: FieldProps & {
  type?: "text" | "date" | "search"; inputMode?: "numeric" | "decimal"; maxLength?: number; placeholder?: string; list?: string;
}) {
  return <LabeledField label={label} help={help} full={full}>{(id, helpId) => <input {...input} id={id} aria-describedby={helpId} value={value}
    onChange={(event) => onChange(event.target.value)} />}</LabeledField>;
}

export function CampaignSelect({ label, value, onChange, help, required, full, choices, empty }: FieldProps & { choices: readonly Choice[]; empty?: string }) {
  return <LabeledField label={label} help={help} full={full}>{(id, helpId) => <select id={id} aria-describedby={helpId} value={value} required={required}
    onChange={(event) => onChange(event.target.value)}>
    {empty !== undefined && <option value="">{empty}</option>}{choices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
  </select>}</LabeledField>;
}
