import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { list } from "../db/store";
import { readProfiles } from "../db/tickets";
import { profileSchema, type AudienceRule, type Profile } from "../domain/audiences";
import { audienceSourceFor, klaviyoMembershipFixture, klaviyoSegment, type AudienceSource } from "../domain/audience-sources";
import { BUSINESS_TIME_ZONE } from "../domain/metrics";
import { KlaviyoError, klaviyoRuntime } from "../integrations/klaviyo";
import { AppError, appAsOf, checkedObject, localDay, type Fields } from "./contracts";
import { reserveKlaviyoRequest } from "./journey-service";
import { workspaceLiveEnabled } from "./workspace-live";

export async function audienceProfiles(mode: string) {
  if (mode === "demo") return (await list("profile_fixture", { limit: 5000 })).map((row) => profileSchema.parse(row.data));
  return readProfiles();
}

type Basis = {
  source: AudienceSource;
  status: "ready" | "demo" | "missing_data" | "missing_segment" | "missing_access" | "paused" | "empty";
  asOf: string;
  profiles: Profile[];
  segmentId?: string;
};

function ticketEvaluationDate(input: Fields, mode: string) {
  const now = appAsOf(mode);
  if (input.asOf) return z.iso.datetime({ offset: true }).parse(input.asOf);
  if (!input.date) return now;
  const chosen = Temporal.PlainDate.from(z.iso.date().parse(input.date));
  const today = localDay(now);
  if (Temporal.PlainDate.compare(chosen, today) > 0) {
    throw new AppError("validation_error", "Vælg i dag eller en tidligere opgørelsesdato.");
  }
  if (chosen.equals(today)) return now;
  return chosen.add({ days: 1 }).toZonedDateTime(BUSINESS_TIME_ZONE).toInstant().subtract({ nanoseconds: 1 }).toString();
}

export async function audienceBasis(rule: AudienceRule, definition: Fields, input: Fields, mode: string): Promise<Basis> {
  const source = audienceSourceFor(definition.audienceSource, rule);
  if (source === "tickets") {
    const asOf = ticketEvaluationDate(input, mode);
    const profiles = await audienceProfiles(mode);
    return { source, status: profiles.length ? mode === "demo" ? "demo" : "ready" : "missing_data", asOf, profiles };
  }

  const asOf = appAsOf(mode);
  const segmentId = klaviyoSegment(rule);
  const base = { source, asOf, profiles: [], segmentId };
  if (!segmentId) return { ...base, status: "missing_segment" };
  if (mode === "demo") {
    if (segmentId !== klaviyoMembershipFixture) return { ...base, status: "missing_segment" };
    const profiles = await audienceProfiles(mode);
    const withMembership = profiles.some((profile) => profile.segments?.includes(segmentId))
      ? profiles
      // Existing demo installations predate the segment flag. Reconstruct the same fixture membership.
      : profiles.map((profile) => /^fixture-buyer-(?:0|4|8|12|16|20)$/.test(profile.id)
        ? { ...profile, segments: [...(profile.segments ?? []), segmentId] }
        : profile);
    return { ...base, profiles: withMembership, status: profiles.length ? "demo" : "missing_data" };
  }

  // A segment lookup returns current membership and cannot reconstruct a historical segment.
  if (input.date || input.asOf) throw new AppError("validation_error", "Klaviyo-segmenter opgøres ved opslagstidspunktet.");
  const workspace = workspaceLiveEnabled(mode);
  if ((!workspace && mode !== "production") || !process.env.KLAVIYO_PRIVATE_API_KEY || Buffer.byteLength(process.env.IDENTITY_HMAC_KEY ?? "") < 32) {
    return { ...base, status: "missing_access" };
  }
  const [connection] = await list("connection", { filters: { provider: "klaviyo", ...(workspace ? { workspaceLive: true, segmentId } : {}) }, limit: 1 });
  if (!connection) return { ...base, status: "missing_access" };
  const config = checkedObject(connection.data.config ?? {});
  if (config.paused === true) return { ...base, status: "paused" };
  if (workspace && config.activated !== true) return { ...base, status: "missing_access" };
  try {
    const memberKeys = await klaviyoRuntime({ reserveRequest: reserveKlaviyoRequest }).segmentMembers(segmentId);
    // The adapter returns HMAC keys only. Klaviyo's email status does not establish ad permission.
    const profiles = memberKeys.map((id) => ({ id, segments: [segmentId] }));
    return { ...base, asOf: appAsOf(mode), profiles, status: profiles.length ? "ready" : "empty" };
  } catch (error) {
    if (error instanceof KlaviyoError) {
      if (error.status === 404) return { ...base, status: "missing_segment" };
      if ([401, 403].includes(error.status)) return { ...base, status: "missing_access" };
    }
    throw error;
  }
}
