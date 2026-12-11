import { describe, expect, it } from "vitest";
import { accountKey, googleAdsAccountList, grantGoogleAdsAccounts, parseGoogleAdsAccounts, primaryGoogleAdsAccount } from "../../src/config/google-ads-accounts";
import { campaignAccounts, demoAccounts, knownAccountsFrom } from "../../src/domain/campaigns";
import { googleAdsAccounts } from "../../src/data/providers";

describe("Google Ads-konti", () => {
  it("læser et valgfrit antal konti fra WORKSPACE_GOOGLE_ADS_ACCOUNTS", () => {
    const accounts = googleAdsAccountList({ WORKSPACE_GOOGLE_ADS_ACCOUNTS: " 111-111-1111:Billetter:primary, 222 222 2222:Erhverv ,3333333333:Årskort:standard,4444444444:Grants:GRANTS " });
    expect(accounts).toEqual([
      { key: "billetter", id: "1111111111", label: "Billetter", role: "primary" },
      { key: "erhverv", id: "2222222222", label: "Erhverv", role: "standard" },
      { key: "aarskort", id: "3333333333", label: "Årskort", role: "standard" },
      { key: "grants", id: "4444444444", label: "Grants", role: "grants" },
    ]);
    expect(primaryGoogleAdsAccount(accounts)?.id).toBe("1111111111");
    expect(grantGoogleAdsAccounts(accounts)).toEqual(["4444444444"]);
    expect(googleAdsAccountList({ WORKSPACE_GOOGLE_ADS_ACCOUNTS: "5555555555:Kun én" })).toHaveLength(1);
  });

  it("vælger den første konto, der ikke er Grants, som primær uden rollen primary", () => {
    expect(primaryGoogleAdsAccount(parseGoogleAdsAccounts("4444444444:Grants:grants,2222222222:Erhverv"))?.id).toBe("2222222222");
    expect(primaryGoogleAdsAccount(parseGoogleAdsAccounts("4444444444:Grants:grants"))).toBeUndefined();
  });

  it("afviser ugyldige lister med en forklaring", () => {
    for (const [value, message] of [
      ["1111111111", /id:navn/], ["111:Kort", /10 cifre/], ["1111111111:", /navnet/], ["1111111111:A:kontant", /rollen/],
      ["1111111111:A,1111111111:B", /flere gange/], ["1111111111:Konto,2222222222:konto", /flere gange/],
      ["1111111111:A:primary,2222222222:B:primary", /primary/], ["1111111111:A:b:c", /id:navn/],
    ] as const) expect(() => parseGoogleAdsAccounts(value), value).toThrow(message);
  });

  it("er bagudkompatibel med B2C-, B2B- og Grants-variablerne", () => {
    expect(googleAdsAccountList({ WORKSPACE_GOOGLE_ADS_B2C_ID: "111-111-1111", WORKSPACE_GOOGLE_ADS_B2B_ID: "2222222222", WORKSPACE_GOOGLE_ADS_GRANTS_ID: "4444444444" })).toEqual([
      { key: "b2c", id: "1111111111", label: "B2C", role: "primary" },
      { key: "b2b", id: "2222222222", label: "B2B", role: "standard" },
      { key: "grants", id: "4444444444", label: "Grants", role: "grants" },
    ]);
    // Listen vinder over de ældre variabler.
    expect(googleAdsAccountList({ WORKSPACE_GOOGLE_ADS_ACCOUNTS: "9999999999:Ny", WORKSPACE_GOOGLE_ADS_B2C_ID: "1111111111" }).map(a => a.id)).toEqual(["9999999999"]);
  });

  it("bruger demokonti i appen, men aldrig til live-tal", () => {
    expect(knownAccountsFrom(googleAdsAccountList({}))).toEqual(demoAccounts);
    expect(googleAdsAccountList({}, { demo: false })).toEqual([]);
    expect(googleAdsAccountList({ WORKSPACE_GOOGLE_ADS_B2C_ID: "1111111111" }, { demo: false }).map(a => a.id)).toEqual(["1111111111"]);
  });

  it("henter live-tal for alle konti undtagen Grants og udelukkede konti", () => {
    expect(googleAdsAccounts({ WORKSPACE_GOOGLE_ADS_ACCOUNTS: "1111111111:A:primary,2222222222:B,3333333333:C,4444444444:G:grants", LIVE_EXCLUDED_GOOGLE_ADS_ACCOUNTS: "3333333333" }))
      .toEqual(["1111111111", "2222222222"]);
  });

  it("bevarer navne og id'er tilpasset under Indstillinger via kontoens nøgle", () => {
    const known = knownAccountsFrom(parseGoogleAdsAccounts("1111111111:B2C:primary,4444444444:Grants:grants"));
    const settings = [{ data: { kind: "campaign_account", accountKey: "b2c", accountId: "5555555555", name: "Billetter" } }];
    expect(campaignAccounts(settings, known)).toEqual([
      { accountKey: "b2c", accountId: "5555555555", name: "Billetter", role: "primary" },
      { accountKey: "grants", accountId: "4444444444", name: "Grants", role: "grants" },
    ]);
    expect(accountKey("Øst & Vest")).toBe("oest-vest");
  });
});
