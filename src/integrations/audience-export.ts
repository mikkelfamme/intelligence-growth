import { createHash } from "node:crypto";
import { z } from "zod";
import { googleAdsExclusionCapability } from "./google-ads";
import { SourceError } from "./source-contract";

export const audienceDestinations = ["internal", "google_ads", "meta"] as const;
const previewSchema = z.object({
  destination: z.enum(audienceDestinations),
  memberCount: z.number().int().nonnegative(),
  activatableCount: z.number().int().nonnegative().nullable(),
  campaignType: z.string().max(100).optional(),
  identitySource: z.enum(["internal_hmac", "authorized_match_pipeline", "unknown"]).default("internal_hmac"),
});
export type AudienceExportInput = z.input<typeof previewSchema>;

export function previewAudienceDestination(input: AudienceExportInput) {
  const parsed = previewSchema.parse(input);
  if (parsed.activatableCount !== null && parsed.activatableCount > parsed.memberCount) {
    throw new SourceError("validation_error", "Aktiverbare medlemmer kan ikke overstige evalueringens medlemstal.");
  }
  const google = parsed.destination === "google_ads" ? googleAdsExclusionCapability(parsed.campaignType) : null;
  const supportedFormat = parsed.destination === "google_ads"
    ? "Google Customer Match / SHA-256 i hex, valider godkendt Google Data Manager-destination"
    : parsed.destination === "meta" ? "Meta Custom Audience / EMAIL og PHONE, SHA-256 i hex" : "CSV / subject_key med intern HMAC";
  const blockers: string[] = [];
  if (parsed.destination !== "internal") {
    if (parsed.identitySource !== "authorized_match_pipeline") blockers.push("Der mangler en godkendt matchidentifikator. Interne HMAC-id'er kan ikke matches hos platformen.");
    if (parsed.activatableCount === null) blockers.push("Antal personer med dokumenteret formål og samtykke er ukendt.");
    if (parsed.activatableCount === 0) blockers.push("Evalueringen har ingen aktiverbare medlemmer.");
    if (google?.status === "unsupported") blockers.push(google.reason);
    if (google?.status === "not_verified") blockers.push(google.reason);
    if (parsed.destination === "meta") blockers.push("Bekræft konkret annoncesæt, ad account, Custom Audience-adgang og kontovilkår før ekstern aktivering.");
  }
  return {
    ...parsed,
    format: supportedFormat,
    state: blockers.length ? "blocked" : "prepared",
    blockers,
    platformStatus: "not_submitted",
    matchCount: null,
    verifiedApplied: false,
    warnings: [],
  };
}

const contactSchema = z.object({
  email: z.email().optional(),
  phone: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(),
  eligibleForAudienceMatching: z.literal(true),
});

export function hashAuthorizedMatchIdentifier(
  identity: unknown,
  destination: "google_ads" | "meta",
  authorization: { approved: boolean; mode: string },
) {
  if (!authorization.approved || authorization.mode !== "production") {
    throw new SourceError("missing_scope", "Matchidentiteter kræver en særskilt godkendt produktionspipeline.", 403);
  }
  const incoming = typeof identity === "object" && identity !== null ? { ...identity } as Record<string, unknown> : {};
  if (typeof incoming.email === "string") incoming.email = incoming.email.trim().toLowerCase();
  const parsed = contactSchema.safeParse(incoming);
  if (!parsed.success || (!parsed.data.email && !parsed.data.phone)) {
    throw new SourceError("validation_error", "Matchfeltet eller den dokumenterede tilladelse er ugyldig.");
  }
  const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
  const { phone } = parsed.data;
  let { email } = parsed.data;
  if (destination === "google_ads" && email) {
    const [local, domain] = email.split("@");
    if (domain === "gmail.com" || domain === "googlemail.com") email = `${local.split("+")[0].replace(/\./g, "")}@${domain}`;
  }
  if (destination === "google_ads") {
    return { ...(email ? { hashedEmail: hash(email) } : {}), ...(phone ? { hashedPhoneNumber: hash(phone) } : {}) };
  }
  return {
    schema: [...(email ? ["EMAIL"] : []), ...(phone ? ["PHONE"] : [])],
    data: [[...(email ? [hash(email)] : []), ...(phone ? [hash(phone.slice(1))] : [])]],
  };
}

export function internalAudienceCsv(keys: readonly string[]) {
  const unique = [...new Set(keys)].sort();
  if (unique.some((key) => !/^[a-zA-Z0-9_.:-]{1,128}$/.test(key))) {
    throw new SourceError("validation_error", "Målgruppeeksport indeholder en ugyldig intern nøgle.");
  }
  return ["subject_key", ...unique].join("\n") + "\n";
}
