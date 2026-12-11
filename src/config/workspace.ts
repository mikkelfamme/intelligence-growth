// Organisationsspecifikke værdier for arbejdsrummet.
//
// Repoet indeholder kun opdigtede demoværdier. De rigtige konto-id'er, projekter og domæner
// sættes som miljøvariabler i den lokale .env eller i Cloud Run, og må aldrig committes.
// Se .env.example for den fulde liste.

import { knownAccountsFrom } from "../domain/campaigns";
import { googleAdsAccountList, grantGoogleAdsAccounts, primaryGoogleAdsAccount, type GoogleAdsAccount } from "./google-ads-accounts";

const text = (key: string, fallback: string) => process.env[key]?.trim() || fallback;

export const workspaceConfig = {
  timeZone: text("WORKSPACE_TIMEZONE", "Europe/Copenhagen"),
  ownerName: text("WORKSPACE_OWNER_NAME", "Ane Akvarist"),
  organizationName: text("WORKSPACE_ORGANIZATION_NAME", "Akvariet"),
  bigQueryProject: text("WORKSPACE_BIGQUERY_PROJECT", "demo-marketing-project"),
  bigQueryDataset: text("WORKSPACE_BIGQUERY_DATASET", "marketing_mart"),
  bigQueryRegion: text("WORKSPACE_BIGQUERY_REGION", "EU"),
  googleAdsPurchaseAction: text("WORKSPACE_GOOGLE_ADS_PURCHASE_ACTION_ID", "5555555555"),
  googleAdsStoreVisitsAction: text("WORKSPACE_GOOGLE_ADS_STORE_VISITS_ACTION_ID", "666666666"),
  metaAccount: text("WORKSPACE_META_ACCOUNT_ID", "9000000000000001"),
  ga4PropertyId: text("WORKSPACE_GA4_PROPERTY_ID", "777777777"),
  siteUrl: text("WORKSPACE_SITE_URL", "https://www.akvarium.example/"),
  shopHostname: text("WORKSPACE_SHOP_HOSTNAME", "shop.akvarium.example"),
  searchConsoleProperty: text("WORKSPACE_SEARCH_CONSOLE_PROPERTY", "sc-domain:akvarium.example"),
} as const;

/** Google Ads-konti fra WORKSPACE_GOOGLE_ADS_ACCOUNTS (eller de tre ældre variabler). Se google-ads-accounts.ts. */
// En ugyldig liste stopper ikke appen: kontolisten er tom (aldrig demokonti), og systemstatus
// svarer setup_required med forklaringen, så fejlen kan ses i appen og i Cloud Run-loggen.
function loadGoogleAdsAccounts(): { accounts: GoogleAdsAccount[]; error?: string } {
  try {
    return { accounts: googleAdsAccountList() };
  } catch (error) {
    const message = error instanceof Error ? error.message : "WORKSPACE_GOOGLE_ADS_ACCOUNTS er ugyldig.";
    console.error(JSON.stringify({ event: "workspace_config_invalid", message }));
    return { accounts: [], error: message };
  }
}
const loaded = loadGoogleAdsAccounts();
export const workspaceGoogleAdsAccounts = loaded.accounts;
export const workspaceConfigError = loaded.error;
export const workspaceGoogleAccounts = workspaceGoogleAdsAccounts.map(account => account.id);
export const workspaceGrantAccounts = grantGoogleAdsAccounts(workspaceGoogleAdsAccounts);
export const workspacePrimaryGoogleAccount = primaryGoogleAdsAccount(workspaceGoogleAdsAccounts)?.id ?? "";
/** Samme konti i formatet, kampagnemodulet bruger (accountKey, accountId, name, role). */
export const workspaceCampaignAccounts = knownAccountsFrom(workspaceGoogleAdsAccounts);
