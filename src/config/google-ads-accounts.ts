// Google Ads-konti for arbejdsrummet.
//
// WORKSPACE_GOOGLE_ADS_ACCOUNTS="id:navn:rolle,id:navn:rolle,..." med et valgfrit antal konti.
//   id     Google Ads-kunde-id, 10 cifre (bindestreger og mellemrum fjernes), fx 111-111-1111
//   navn   visningsnavn i kampagnelister og filtre, fx Billetter
//   rolle  valgfri: primary | standard | grants (standard er standard)
//          primary  kontoen med købs- og butiksbesøgskonverteringerne (WORKSPACE_GOOGLE_ADS_*_ACTION_ID)
//          grants   annoncekredit: holdes adskilt fra kontant forbrug, kan ikke få kontante budgetændringer
//                   og indgår ikke i dagens live-tal
//
// Bagudkompatibelt: er listen ikke sat, bygges den af WORKSPACE_GOOGLE_ADS_B2C_ID (primary, »B2C«),
// WORKSPACE_GOOGLE_ADS_B2B_ID (standard, »B2B«) og WORKSPACE_GOOGLE_ADS_GRANTS_ID (grants, »Grants«).
// Er ingen af dem sat, bruges tre opdigtede demokonti.

export const googleAdsRoles = ["primary", "standard", "grants"] as const;
export type GoogleAdsRole = typeof googleAdsRoles[number];
export type GoogleAdsAccount = { key: string; id: string; label: string; role: GoogleAdsRole };

type Env = Readonly<Record<string, string | undefined>>;

const legacy = [
  { variable: "WORKSPACE_GOOGLE_ADS_B2C_ID", key: "b2c", label: "B2C", role: "primary", demo: "1111111111" },
  { variable: "WORKSPACE_GOOGLE_ADS_B2B_ID", key: "b2b", label: "B2B", role: "standard", demo: "2222222222" },
  { variable: "WORKSPACE_GOOGLE_ADS_GRANTS_ID", key: "grants", label: "Grants", role: "grants", demo: "4444444444" },
] as const;

export class GoogleAdsAccountsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoogleAdsAccountsError";
  }
}

/** Stabil nøgle til indstillinger og skabeloner: navnet med små bogstaver, fx »B2C« → »b2c«. */
export function accountKey(label: string) {
  return label.toLowerCase().replace(/æ/g, "ae").replace(/ø/g, "oe").replace(/å/g, "aa")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

export function parseGoogleAdsAccounts(value: string): GoogleAdsAccount[] {
  const accounts = value.split(",").map((entry, index) => {
    const parts = entry.split(":").map(part => part.trim());
    const where = `WORKSPACE_GOOGLE_ADS_ACCOUNTS, konto ${index + 1}`;
    if (parts.length < 2 || parts.length > 3) throw new GoogleAdsAccountsError(`${where}: skriv id:navn eller id:navn:rolle.`);
    const id = parts[0].replace(/[-\s]/g, "");
    const label = parts[1];
    const role = (parts[2] || "standard").toLowerCase();
    if (!/^\d{10}$/.test(id)) throw new GoogleAdsAccountsError(`${where}: id skal være 10 cifre.`);
    if (!label || label.length > 60) throw new GoogleAdsAccountsError(`${where}: navnet mangler eller er for langt.`);
    if (!(googleAdsRoles as readonly string[]).includes(role)) throw new GoogleAdsAccountsError(`${where}: rollen skal være ${googleAdsRoles.join(", ")}.`);
    const key = accountKey(label);
    if (!key) throw new GoogleAdsAccountsError(`${where}: navnet skal indeholde bogstaver eller tal.`);
    return { key, id, label, role: role as GoogleAdsRole };
  });
  const duplicate = (field: "id" | "key") => accounts.find((account, index) => accounts.findIndex(other => other[field] === account[field]) !== index);
  if (duplicate("id")) throw new GoogleAdsAccountsError(`WORKSPACE_GOOGLE_ADS_ACCOUNTS: konto-id ${duplicate("id")!.id} står flere gange.`);
  if (duplicate("key")) throw new GoogleAdsAccountsError(`WORKSPACE_GOOGLE_ADS_ACCOUNTS: navnet »${duplicate("key")!.label}« står flere gange.`);
  if (accounts.filter(account => account.role === "primary").length > 1) throw new GoogleAdsAccountsError("WORKSPACE_GOOGLE_ADS_ACCOUNTS: højst én konto kan have rollen primary.");
  return accounts;
}

/**
 * Kontolisten fra miljøet. Med `demo: false` returneres kun konti, der faktisk er konfigureret,
 * så live-tal aldrig hentes for demokonti.
 */
export function googleAdsAccountList(env: Env = process.env, { demo = true } = {}): GoogleAdsAccount[] {
  const list = env.WORKSPACE_GOOGLE_ADS_ACCOUNTS?.trim();
  if (list) return parseGoogleAdsAccounts(list);
  const configured = legacy.some(entry => env[entry.variable]?.trim());
  return legacy.flatMap(entry => {
    const id = env[entry.variable]?.trim().replace(/[-\s]/g, "") || (configured || !demo ? "" : entry.demo);
    if (!id) return demo && configured ? [{ key: entry.key, id: entry.demo, label: entry.label, role: entry.role }] : [];
    return [{ key: entry.key, id, label: entry.label, role: entry.role }];
  });
}

/** Kontoen med konverteringshandlingerne: rollen primary, ellers den første konto, der ikke er Grants. */
export function primaryGoogleAdsAccount(accounts: readonly GoogleAdsAccount[]) {
  return accounts.find(account => account.role === "primary") ?? accounts.find(account => account.role !== "grants");
}

export function grantGoogleAdsAccounts(accounts: readonly GoogleAdsAccount[]) {
  return accounts.filter(account => account.role === "grants").map(account => account.id);
}
