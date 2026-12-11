import { describe, expect, it } from "vitest";
import { IAP_HEADER, IAP_ISSUER, iapEnabled, iapSettings, iapUser, type IapClaims } from "../../src/server/iap";

const env = { AUTH_MODE: "iap", IAP_AUDIENCE: "/projects/123456789/global/backendServices/987654321", IAP_ALLOWED_DOMAIN: "akvarium.example" };
const assertion = "aaa.bbb.ccc";
const request = (headers: Record<string, string> = { [IAP_HEADER]: assertion }) => new Request("https://growth.akvarium.example/api/v1/today", { headers });
const verifier = (claims: IapClaims) => async (token: string, audience: string) => {
  expect(token).toBe(assertion);
  expect(audience).toBe(env.IAP_AUDIENCE);
  return claims;
};
const valid = { iss: IAP_ISSUER, sub: "accounts.google.com:1001", email: "ane@akvarium.example", hd: "akvarium.example" };

describe("IAP-login", () => {
  it("er kun slået til med AUTH_MODE=iap og kræver gyldig konfiguration", () => {
    expect(iapEnabled({})).toBe(false);
    expect(iapEnabled(env)).toBe(true);
    expect(() => iapSettings({ ...env, IAP_AUDIENCE: "forkert" })).toThrow(/IAP_AUDIENCE/);
    expect(() => iapSettings({ ...env, IAP_ALLOWED_DOMAIN: "" })).toThrow(/IAP_ALLOWED_DOMAIN/);
  });

  it("godtager en verificeret bruger fra det tilladte domæne", async () => {
    await expect(iapUser(request(), env, verifier(valid))).resolves.toEqual({ id: "iap-1001", email: "ane@akvarium.example", domain: "akvarium.example" });
  });

  it("afviser forespørgsler uden IAP-header eller med ugyldig signatur", async () => {
    await expect(iapUser(request({}), env, verifier(valid))).rejects.toMatchObject({ status: 401 });
    await expect(iapUser(request({ "x-goog-authenticated-user-email": "accounts.google.com:ane@akvarium.example" }), env, verifier(valid))).rejects.toMatchObject({ status: 401 });
    await expect(iapUser(request(), env, async () => { throw new Error("bad signature"); })).rejects.toMatchObject({ status: 401 });
  });

  it("afviser konti uden for Workspace-domænet", async () => {
    await expect(iapUser(request(), env, verifier({ ...valid, email: "ane@gmail.com", hd: undefined }))).rejects.toMatchObject({ status: 403 });
    await expect(iapUser(request(), env, verifier({ ...valid, email: "ane@andet.example", hd: "akvarium.example" }))).rejects.toMatchObject({ status: 403 });
    await expect(iapUser(request(), env, verifier({ ...valid, iss: "https://evil.example" }))).rejects.toMatchObject({ status: 401 });
  });
});
