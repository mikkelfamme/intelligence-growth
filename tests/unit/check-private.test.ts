import { describe, expect, it } from "vitest";
import { placeholderNumber, readDenylist, scanText } from "../../scripts/check-private";

// Realistiske værdier bygges stykvis, så filen selv består kontrollen.
const real = (...parts: string[]) => parts.join("");
const kinds = (text: string, denylist: string[] = []) => scanText("fil.ts", text, denylist).map(finding => finding.kind);

describe("privatlivskontrol", () => {
  it("finder termer fra denylisten uden at gengive dem", () => {
    const findings = scanText("fil.ts", "const navn = 'Hemmelig Organisation';", ["hemmelig organisation"]);
    expect(findings).toEqual([{ file: "fil.ts", line: 1, kind: "denylist" }]);
    expect(kinds("hemmeligheder", ["=hemmelig"])).toEqual([]);
    expect(kinds("en hemmelig plan", ["=hemmelig"])).toEqual(["denylist"]);
  });

  it("læser denylisten fra fil og PRIVATE_DENYLIST, uden kommentarer", () => {
    expect(readDenylist("findes-ikke", { PRIVATE_DENYLIST: "# kommentar\nTerm A\n\nterm a\n=Ord" })).toEqual(["term a", "=ord"]);
  });

  it("finder rigtige e-mailadresser, men ikke opdigtede", () => {
    expect(kinds(real("IAP_ALLOWED_EMAILS=person@firma", ".dk,privat@", "gmail.com"))).toEqual(["e-mailadresse", "e-mailadresse"]);
    expect(kinds("ane@akvarium.example akvariet@gmail.example bo@test.invalid")).toEqual([]);
  });

  it("finder konto-id'er, men ikke pladsholdere", () => {
    expect(kinds(real("WORKSPACE_GOOGLE_ADS_B2C_ID=", "5173920468"))).toEqual(["Google Ads-konto-id"]);
    expect(kinds(real("kunde 517-", "392-0468"))).toEqual(["Google Ads-konto-id"]);
    expect(kinds(real("act_", "58201937465 properties/", "48291736 projects/", "58201937465"))).toEqual(["Meta-konto-id", "GA4-property", "GCP-projektnummer"]);
    expect(kinds("customers/1111111111 act_9000000000000001 properties/777777777 projects/123456789 111-111-1111")).toEqual([]);
    expect(placeholderNumber("0000000001")).toBe(true);
    expect(placeholderNumber("5173920468")).toBe(false);
  });

  it("finder domæner, men ikke kode, opdigtede domæner eller kendte tjenester", () => {
    expect(kinds(real("https://www.firma", ".dk/billetter"))).toEqual(["domæne"]);
    expect(kinds("https://www.akvarium.example/ https://googleads.googleapis.com/v1 row.data.dk impact.netChange")).toEqual([]);
    expect(kinds(real("https://growth-", "58201937465.europe-west1.run.app"))).toEqual(["Cloud Run-adresse"]);
  });

  it("kan undtage en bevidst linje", () => {
    expect(kinds(real("privat@", "gmail.com // privacy-check: ignore-line"))).toEqual([]);
  });
});
