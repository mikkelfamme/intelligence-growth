import { z } from "zod";
import { funnelRoleSchema } from "./funnel";
import type { GoogleAdsAccount, GoogleAdsRole } from "../config/google-ads-accounts";

export const campaignChannels = ["google", "meta", "openai", "bing", "other"] as const;
export const channelLabels = { google: "Google", meta: "Meta", openai: "OpenAI", bing: "Bing", other: "Andet" };
export type KnownAccount = { accountKey: string; accountId: string; name: string; role: GoogleAdsRole };

/** Opdigtede demokonti. Server og UI bruger de konfigurerede konti (WORKSPACE_GOOGLE_ADS_ACCOUNTS), når de findes. */
export const demoAccounts: readonly KnownAccount[] = [
  { accountKey: "b2c", accountId: "1111111111", name: "B2C", role: "primary" },
  { accountKey: "b2b", accountId: "2222222222", name: "B2B", role: "standard" },
  { accountKey: "grants", accountId: "4444444444", name: "Grants", role: "grants" },
];

export function knownAccountsFrom(accounts: readonly GoogleAdsAccount[]): KnownAccount[] {
  return accounts.map(({ key, id, label, role }) => ({ accountKey: key, accountId: id, name: label, role }));
}

/** Kontiene med de navne og id'er, der er tilpasset under Indstillinger. */
export function campaignAccounts(settings: { data: Record<string, unknown> }[], known: readonly KnownAccount[] = demoAccounts) {
  return known.map(account => {
    const custom = settings.find(({ data }) => data.kind === "campaign_account" && data.accountKey === account.accountKey);
    return {
      accountKey: account.accountKey,
      accountId: typeof custom?.data.accountId === "string" ? custom.data.accountId : account.accountId,
      name: typeof custom?.data.name === "string" ? custom.data.name : account.name,
      role: account.role,
    };
  });
}

const channelAliases = {
  google: ["google", "google_ads", "google ads", "search", "gads", "pmax"],
  meta: ["meta", "meta ads", "social", "facebook", "instagram"],
  openai: ["openai", "openai ads", "openai_ads", "chatgpt"],
  bing: ["bing", "microsoft", "microsoft ads", "microsoft_ads"],
} as const;

function alias(value: unknown) {
  return typeof value === "string" ? value.trim().toLowerCase().replace(/^import:/, "") : "";
}
export function campaignChannel(data: { source?: unknown; channel?: unknown }): typeof campaignChannels[number] {
  const channel = alias(data.channel);
  if (channel === "other") return "other";
  const source = alias(data.source);
  for (const key of ["google", "meta", "openai", "bing"] as const) {
    const aliases: readonly string[] = channelAliases[key];
    if (aliases.includes(channel)) return key;
  }
  for (const key of ["google", "meta", "openai", "bing"] as const) {
    const aliases: readonly string[] = channelAliases[key];
    if (aliases.includes(source)) return key;
  }
  return "other";
}

const legacyChannels = new Set(["outdoor","streaming","print","radio","tv","tv2 play","offline"]);
export function externalMedia(data: { source?: unknown; channel?: unknown; tracking?: unknown }) {
  return data.tracking !== "utm" && (legacyChannels.has(alias(data.source)) || legacyChannels.has(alias(data.channel)));
}

export const campaignStatuses = ["active", "paused", "planned", "ended"] as const;
const label = z.string().trim().min(1).max(240);
const optionalText = label.nullish();
const utmText = z.string().trim().min(1).max(250).nullish();
export const campaignDefaultsSchema = z.object({
  source: optionalText, externalId: optionalText, accountId: optionalText,
  channel: optionalText, otherChannel: optionalText, product: optionalText, market: optionalText, region: optionalText,
  tracking: z.enum(["ads","utm"]).optional(),
  utmSource: utmText, utmMedium: utmText, utmCampaign: utmText,
  primary: z.union([funnelRoleSchema,z.literal("unknown"),z.literal("")]).nullish(),
  secondary: z.array(funnelRoleSchema).max(4).optional(),
  validFrom: z.iso.date().nullish(), validTo: z.iso.date().nullish(),
  status: z.enum(campaignStatuses).optional(), following: z.boolean().optional(),
}).loose();

export const campaignRecordSchema = campaignDefaultsSchema.extend({ name: label }).superRefine((data, ctx) => {
  if (data.channel === "other" && !data.otherChannel) {
    ctx.addIssue({ code: "custom", path: ["otherChannel"], message: "Skriv navnet på kanalen." });
  }
  if (data.tracking === "utm") {
    for (const field of ["utmSource","utmMedium","utmCampaign"] as const) {
      if (!data[field]) ctx.addIssue({ code: "custom", path: [field], message: "Angiv den præcise UTM-værdi fra kampagnelinket." });
    }
  }
  if (data.validFrom && data.validTo && data.validFrom > data.validTo) {
    ctx.addIssue({ code: "custom", path: ["validTo"], message: "Slutdatoen skal være på eller efter startdatoen." });
  }
});
