import type { AudienceRule } from "./audiences";

export type AudienceSource = "tickets" | "klaviyo";
export const klaviyoMembershipFixture = "fixture-aarskort-300";
export const klaviyoSegmentIdPattern = /^(?!\.{1,2}$)[A-Za-z0-9._:-]{1,150}$/;

export function klaviyoSegment(rule: AudienceRule): string | undefined {
  return rule.op === "condition" && rule.field === "segment" && rule.operator === "eq" &&
    typeof rule.value === "string" && klaviyoSegmentIdPattern.test(rule.value) ? rule.value : undefined;
}

export function audienceSourceFor(value: unknown, rule: AudienceRule): AudienceSource {
  if (value === "tickets" || value === "klaviyo") return value;
  return klaviyoSegment(rule) ? "klaviyo" : "tickets";
}
