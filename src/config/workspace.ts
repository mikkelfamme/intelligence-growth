// Organisationsspecifikke værdier for arbejdsrummet.
//
// Repoet indeholder kun opdigtede demoværdier. De rigtige konto-id'er, projekter og domæner
// sættes som miljøvariabler i den lokale .env eller i Cloud Run, og må aldrig committes.
// Se .env.example for den fulde liste.

const text = (key: string, fallback: string) => process.env[key]?.trim() || fallback;

export const workspaceConfig = {
  timeZone: text("WORKSPACE_TIMEZONE", "Europe/Copenhagen"),
  ownerName: text("WORKSPACE_OWNER_NAME", "Ane Akvarist"),
  organizationName: text("WORKSPACE_ORGANIZATION_NAME", "Akvariet"),
  bigQueryProject: text("WORKSPACE_BIGQUERY_PROJECT", "demo-marketing-project"),
  bigQueryDataset: text("WORKSPACE_BIGQUERY_DATASET", "marketing_mart"),
  bigQueryRegion: text("WORKSPACE_BIGQUERY_REGION", "EU"),
  googleAdsB2c: text("WORKSPACE_GOOGLE_ADS_B2C_ID", "1111111111"),
  googleAdsB2b: text("WORKSPACE_GOOGLE_ADS_B2B_ID", "2222222222"),
  googleAdsGrants: text("WORKSPACE_GOOGLE_ADS_GRANTS_ID", "4444444444"),
  googleAdsPurchaseAction: text("WORKSPACE_GOOGLE_ADS_PURCHASE_ACTION_ID", "5555555555"),
  googleAdsStoreVisitsAction: text("WORKSPACE_GOOGLE_ADS_STORE_VISITS_ACTION_ID", "666666666"),
  metaAccount: text("WORKSPACE_META_ACCOUNT_ID", "9000000000000001"),
  ga4PropertyId: text("WORKSPACE_GA4_PROPERTY_ID", "777777777"),
  siteUrl: text("WORKSPACE_SITE_URL", "https://www.akvarium.example/"),
  shopHostname: text("WORKSPACE_SHOP_HOSTNAME", "shop.akvarium.example"),
  searchConsoleProperty: text("WORKSPACE_SEARCH_CONSOLE_PROPERTY", "sc-domain:akvarium.example"),
} as const;

export const workspaceGoogleAccounts = [
  workspaceConfig.googleAdsB2c, workspaceConfig.googleAdsB2b, workspaceConfig.googleAdsGrants,
];
