import { afterEach, describe, expect, it, vi } from "vitest";
import { list, type RecordData } from "../../src/db/store";
import { readProfiles } from "../../src/db/tickets";
import { evaluateAudience, type AudienceRule } from "../../src/domain/audiences";
import { klaviyoMembershipFixture } from "../../src/domain/audience-sources";
import { audienceBasis } from "../../src/server/audience-source";

vi.mock("../../src/db/store", () => ({ list: vi.fn() }));
vi.mock("../../src/db/tickets", () => ({ readProfiles: vi.fn() }));
vi.mock("../../src/server/journey-service", () => ({ reserveKlaviyoRequest: vi.fn() }));

const segmentRule = (value: string): AudienceRule => ({ op: "condition", field: "segment", operator: "eq", value });
const example = segmentRule(klaviyoMembershipFixture);
const settings = { audienceSource: "klaviyo" };
function record(data: RecordData["data"]): RecordData {
  return { id: crypto.randomUUID(), kind: "connection", dataMode: "test", data, version: 1, archivedAt: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}

function mockProvider(status: number, payload: unknown) {
  vi.stubEnv("KLAVIYO_PRIVATE_API_KEY", "fixture-read-credential");
  vi.stubEnv("IDENTITY_HMAC_KEY", "fixture-pseudonym-key-length-over-thirty-two");
  vi.stubEnv("KLAVIYO_WRITE_API_KEY", "");
  vi.mocked(list).mockResolvedValue([record({ provider: "klaviyo" })]);
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/vnd.api+json" } }),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("segmentevaluering med tydeligt datagrundlag", () => {
  it("genskaber demoens Årskort-segment fra ældre fixtureprofiler og kontrollerer annoncetilladelse særskilt", async () => {
    const provider = vi.spyOn(globalThis, "fetch");
    vi.mocked(list).mockResolvedValue([
      record({ id: "fixture-buyer-0", segments: [], consents: [{ channel: "email", purpose: "marketing", status: "granted", at: "2026-11-20T10:00:00Z" }] }),
      record({ id: "fixture-buyer-1", segments: [] }),
      record({ id: "fixture-buyer-4", segments: [], consents: [{ channel: "ads", purpose: "marketing", status: "granted", at: "2026-11-20T10:00:00Z" }] }),
    ]);
    const basis = await audienceBasis(example, settings, {}, "demo");
    expect(basis).toMatchObject({ source: "klaviyo", status: "demo", segmentId: klaviyoMembershipFixture });
    expect(evaluateAudience(example, basis.profiles, basis.asOf, { channel: "ads" })).toMatchObject({
      totalProfiles: 3, count: 2, activatable: 1, consentUnknown: 1,
    });
    expect(provider).not.toHaveBeenCalled();
  });

  it("læser kun profilreferencer fra segmentets endpoint og pseudonymiserer før evaluering", async () => {
    const provider = mockProvider(200, {
      data: [{ id: "provider-profile-fixture", type: "profile", attributes: { email: "synthetic@example.invalid" } }],
    });
    const rule = segmentRule("configured-segment");
    const basis = await audienceBasis(rule, settings, {}, "production");
    expect(provider).toHaveBeenCalledTimes(1);
    const [url, call] = provider.mock.calls[0];
    const endpoint = new URL(String(url));
    expect(endpoint.pathname).toBe("/api/segments/configured-segment/profiles/");
    expect(endpoint.searchParams.get("fields[profile]")).toBe("id");
    expect(call?.method).toBe("GET");
    expect(basis).toMatchObject({ status: "ready", source: "klaviyo" });
    expect(basis.profiles[0].id).toMatch(/^[a-z0-9]+:[a-f0-9]{64}$/);
    expect(JSON.stringify(basis.profiles)).not.toContain("provider-profile-fixture");
    expect(JSON.stringify(basis.profiles)).not.toContain("synthetic@example.invalid");
    expect(evaluateAudience(rule, basis.profiles, basis.asOf, { channel: "ads" })).toMatchObject({
      count: 1, activatable: 0, consentUnknown: 1,
    });
  });

  it("adskiller et tomt segment fra manglende læseadgang", async () => {
    const provider = mockProvider(200, { data: [] });
    const rule = segmentRule("configured-segment");
    expect(await audienceBasis(rule, settings, {}, "production")).toMatchObject({ status: "empty", profiles: [] });
    provider.mockResolvedValueOnce(new Response(JSON.stringify({ errors: [] }), { status: 403 }));
    expect(await audienceBasis(rule, settings, {}, "production")).toMatchObject({ status: "missing_access", profiles: [] });
  });

  it("bruger den aktuelle medlemsliste og afviser en historisk opgørelsesdato", async () => {
    const provider = vi.spyOn(globalThis, "fetch");
    await expect(audienceBasis(example, settings, { date: "2026-10-01" }, "production"))
      .rejects.toThrow("Klaviyo-segmenter opgøres ved opslagstidspunktet.");
    expect(provider).not.toHaveBeenCalled();
  });

  it("bevarer gyldigt Årskort og ukendt korttype som forskellige udfald", () => {
    const membership = { validFrom: "2026-01-01", validTo: "2026-12-31", status: "active" as const };
    const result = evaluateAudience({ op: "condition", field: "validMembership", operator: "is_true" }, [
      { id: "member", memberships: [{ ...membership, product: "membership" }] },
      { id: "other", memberships: [{ ...membership, product: "gift_card" }] },
      { id: "unknown", memberships: [membership] },
    ], "2026-11-24T08:00:00Z");
    expect(result).toMatchObject({ count: 1, excluded: 1, unknown: 1 });
  });

  it("bruger valgt lokal slutdato for et historisk billetudtræk", async () => {
    vi.mocked(readProfiles).mockResolvedValue([]);
    const rule: AudienceRule = { op: "condition", field: "validMembership", operator: "is_true" };
    expect(await audienceBasis(rule, {}, { date: "2026-03-29" }, "test")).toMatchObject({
      source: "tickets", asOf: "2026-03-29T21:59:59.999999999Z",
    });
  });
});
