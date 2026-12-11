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
    expect(() => iapSettings({ ...env, IAP_ALLOWED_DOMAIN: "akvarium" })).toThrow(/IAP_ALLOWED_DOMAIN/);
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
    await expect(iapUser(request(), env, verifier({ ...valid, email: "ane@gmail.example", hd: undefined }))).rejects.toMatchObject({ status: 403 });
    await expect(iapUser(request(), env, verifier({ ...valid, email: "ane@andet.example", hd: "akvarium.example" }))).rejects.toMatchObject({ status: 403 });
    await expect(iapUser(request(), env, verifier({ ...valid, iss: "https://evil.example" }))).rejects.toMatchObject({ status: 401 });
  });

  describe("IAP_ALLOWED_EMAILS", () => {
    const listOnly = { AUTH_MODE: "iap", IAP_AUDIENCE: env.IAP_AUDIENCE, IAP_ALLOWED_EMAILS: "akvariet@gmail.example,ane@akvarium.example" };
    const both = { ...env, IAP_ALLOWED_EMAILS: "akvariet@gmail.example" };
    const gmail = { ...valid, sub: "accounts.google.com:2002", email: "akvariet@gmail.example", hd: undefined };

    it("kræver mindst én af IAP_ALLOWED_DOMAIN og IAP_ALLOWED_EMAILS", () => {
      expect(() => iapSettings({ AUTH_MODE: "iap", IAP_AUDIENCE: env.IAP_AUDIENCE })).toThrow(expect.objectContaining({ code: "setup_required", status: 503 }));
      expect(() => iapSettings({ ...env, IAP_ALLOWED_DOMAIN: "" })).toThrow(/Angiv IAP_ALLOWED_DOMAIN, IAP_ALLOWED_EMAILS/);
      expect(() => iapSettings({ ...listOnly, IAP_ALLOWED_EMAILS: " , " })).toThrow(/IAP_ALLOWED_EMAILS/);
    });

    it("afviser en ugyldig liste", () => {
      for (const list of ["ane", "ane@akvarium.example;bo@akvarium.example", "ane@akvarium.example,,bo@akvarium.example", "ane@akvarium", "ane bo@akvarium.example"]) {
        expect(() => iapSettings({ ...listOnly, IAP_ALLOWED_EMAILS: list }), list).toThrow(expect.objectContaining({ code: "setup_required", message: expect.stringMatching(/IAP_ALLOWED_EMAILS/) }));
      }
    });

    it("normaliserer store bogstaver og mellemrum i listen", () => {
      expect([...iapSettings({ ...listOnly, IAP_ALLOWED_EMAILS: "  Akvariet@Gmail.EXAMPLE ,ANE@akvarium.example  " }).emails]).toEqual(["akvariet@gmail.example", "ane@akvarium.example"]);
    });

    it("liste alene: lukker navngivne konti ind, også uden hd-claim", async () => {
      await expect(iapUser(request(), listOnly, verifier(gmail))).resolves.toEqual({ id: "iap-2002", email: "akvariet@gmail.example", domain: "gmail.example" });
      await expect(iapUser(request(), listOnly, verifier(valid))).resolves.toMatchObject({ id: "iap-1001", email: "ane@akvarium.example" });
    });

    it("liste alene: afviser andre konti fra samme domæne", async () => {
      await expect(iapUser(request(), listOnly, verifier({ ...valid, email: "bo@akvarium.example" }))).rejects.toMatchObject({ code: "owner_forbidden", status: 403 });
    });

    it("domæne alene: kræver stadig hd-claim", async () => {
      await expect(iapUser(request(), env, verifier({ ...valid, hd: undefined }))).rejects.toMatchObject({ code: "owner_forbidden", status: 403 });
    });

    it("begge: lukker både domænet og navngivne konti ind", async () => {
      await expect(iapUser(request(), both, verifier(valid))).resolves.toMatchObject({ email: "ane@akvarium.example" });
      await expect(iapUser(request(), both, verifier({ ...valid, email: "bo@akvarium.example" }))).resolves.toMatchObject({ email: "bo@akvarium.example" });
      await expect(iapUser(request(), both, verifier(gmail))).resolves.toMatchObject({ email: "akvariet@gmail.example" });
    });

    it("afviser en ukendt e-mail med 403 owner_forbidden", async () => {
      await expect(iapUser(request(), both, verifier({ ...gmail, email: "fremmed@gmail.example" }))).rejects.toMatchObject({ code: "owner_forbidden", status: 403 });
      await expect(iapUser(request(), listOnly, verifier({ ...gmail, email: "akvariet@gmail.example.invalid" }))).rejects.toMatchObject({ status: 403 });
    });

    it("matcher e-mailen fra JWT uanset store bogstaver og mellemrum", async () => {
      await expect(iapUser(request(), listOnly, verifier({ ...gmail, email: " AkVariet@Gmail.Example " }))).resolves.toMatchObject({ email: "akvariet@gmail.example" });
    });

    it("kræver stadig gyldig JWT, også for navngivne konti", async () => {
      await expect(iapUser(request({ "x-goog-authenticated-user-email": "accounts.google.com:akvariet@gmail.example" }), listOnly, verifier(gmail))).rejects.toMatchObject({ status: 401 });
      await expect(iapUser(request(), listOnly, async () => { throw new Error("expired"); })).rejects.toMatchObject({ status: 401 });
      await expect(iapUser(request(), listOnly, verifier({ ...gmail, iss: "https://evil.example" }))).rejects.toMatchObject({ status: 401 });
    });
  });
});
