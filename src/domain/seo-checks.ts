import { z } from "zod";

export const seoCheckOptions = [
  { value: "page_check", label: "Sidetjek", help: "Se om siden åbner, og om den beder søgemaskiner om at udelade den." },
  { value: "short_audit", label: "Kort SEO-analyse", help: "Tjek titel, beskrivelse og overskrifter, og få forslag til, hvad du kan rette." },
  { value: "full_audit", label: "Grundig SEO-analyse", help: "Gennemgå også links, Googles indeksering og udviklingen i søgetrafik." },
] as const;
export type SeoCheckType = typeof seoCheckOptions[number]["value"];

export function seoCheckLabel(value: unknown) {
  return seoCheckOptions.find((option) => option.value === value)?.label ?? seoCheckOptions[0].label;
}

export const seoCheckSchema = z.object({
  name: z.string().trim().min(1).max(240),
  url: z.url().max(2000).refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && ["akvarium.example", "www.akvarium.example"].includes(url.hostname)
      && !url.username && !url.password && !url.port;
  }, { message: "Indsæt en HTTPS-adresse på akvarium.example." }),
  scheduledDate: z.iso.date(),
  taskType: z.enum(["page_check", "short_audit", "full_audit"]),
  note: z.string().trim().max(3000).nullish(),
  status: z.enum(["planned", "done"]),
  completedDate: z.iso.date().nullish(),
}).loose();
