// Fejler, hvis repoet indeholder oplysninger, der kan identificere organisationen eller dens folk.
//
//   pnpm check:private            alle filer, git kender (committede og nye, ikke-ignorerede)
//   pnpm check:private --staged   kun det, der er lagt klar til commit (bruges af .githooks/pre-commit)
//
// To slags kontrol:
// 1. Denylist: termer fra den lokale fil .denylist (én pr. linje, # er kommentar, store/små bogstaver ligegyldige).
//    En term matcher som delstreng. Start linjen med = for kun at matche hele ord (fx =akvariet matcher ikke akvarietsdag).
//    Filen er i .gitignore og må aldrig committes. I CI læses termerne fra hemmeligheden PRIVATE_DENYLIST.
// 2. Mønstre: e-mailadresser, Google Ads-, Meta- og GA4-id'er, GCP-projektnumre, Cloud Run-adresser og
//    domæner, der ikke er opdigtede (akvarium.example, *.example, *.test, *.invalid, localhost) eller kendte
//    tjenester (Google, Meta, GitHub osv.).
//
// Udskriver aldrig selve fundet fra denylisten, kun fil, linje og kontroltype, så loggen ikke lækker termen.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

export type Finding = { file: string; line: number; kind: string; match?: string };

const skippedFiles = [/^pnpm-lock\.yaml$/, /(^|\/)[^/]+\.lock$/, /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|gz|parquet|xlsx)$/i, /^ACCEPTANCE_FIXTURES\.json$/];

// Opdigtede og reserverede domæner (RFC 2606/6761) samt tjenester, appen taler med eller linker til.
const allowedDomainSuffixes = [
  "example", "example.com", "example.org", "example.net", "test", "invalid", "localhost", "local", "internal",
  "google.com", "googleapis.com", "gstatic.com", "googleusercontent.com", "googlesyndication.com", "doubleclick.net",
  "google-analytics.com", "googletagmanager.com", "withgoogle.com", "cloud.google.com", "g.co", "goo.gl", "pkg.dev",
  "facebook.com", "facebook.net", "fb.com", "meta.com", "instagram.com",
  "microsoft.com", "bing.com", "openai.com", "chatgpt.com", "anthropic.com", "claude.ai", "claude.com",
  "klaviyo.com", "github.com", "githubusercontent.com", "github.io", "npmjs.com", "npmjs.org", "nodejs.org", "pnpm.io",
  "nextjs.org", "vercel.com", "react.dev", "reactjs.org", "typescriptlang.org", "w3.org", "schema.org", "mozilla.org",
  "postgresql.org", "docker.com", "docker.io", "ghcr.io", "ubuntu.com", "debian.org", "python.org", "pypi.org",
  "astral.sh", "pytorch.org", "tensorflow.org", "jax.dev", "readthedocs.io", "ietf.org", "rfc-editor.org",
  "iana.org", "unicode.org", "tailwindcss.com", "lucide.dev", "radix-ui.com", "tanstack.com", "zod.dev",
  "drizzle.team", "vitest.dev", "playwright.dev", "eslint.org", "json-schema.org", "opengraphprotocol.org",
  "ogp.me", "creativecommons.org", "spdx.org", "wikipedia.org", "web.dev", "developers.google.com",
  "pagespeedonline.googleapis.com", "run.app", "cloudfunctions.net", "appspot.com", "gov.uk", "europa.eu",
  "knative.dev", "statsmodels.org", "pgboss.io", "enterprisedb.com", "microsoftonline.com", "windows.net",
  "cloudfront.net", "pexels.com", "klaviyo-demo.com", "pythonhosted.org", "test.com",
];
// Webmail-domæner må nævnes som domæner (fx regler for e-mailnormalisering), men adresser på dem kontrolleres.
const webmailDomains = ["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "icloud.com", "yahoo.com"];
const allowedEmailDomains = [...allowedDomainSuffixes, "users.noreply.github.com"];

const domainSuffixAllowed = (host: string, suffixes: string[]) => {
  const value = host.toLowerCase().replace(/\.$/, "");
  return suffixes.some(suffix => value === suffix || value.endsWith(`.${suffix}`));
};

/** Tal, der tydeligvis er opdigtede: samme ciffer, fortløbende, eller nuller efterfulgt af få cifre. */
export function placeholderNumber(value: string) {
  const digits = value.replace(/\D/g, "");
  return /^(\d)\1+$/.test(digits) || "01234567890123456789".includes(digits) || "98765432109876543210".includes(digits)
    || /^0+\d{1,3}$/.test(digits) || /^(\d)\1*0+\d{1,2}$/.test(digits) || /^(\d)\1{2,}(\d)\2{2,}(\d)\3{2,}\d?$/.test(digits);
}

// Endelser, der ligner domæner i kode men ikke er det (filnavne, egenskaber).
const codeExtensions = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "md", "css", "sql", "yaml", "yml", "html", "txt", "csv", "py", "sh", "cmd", "ps1", "env", "toml", "lock", "map", "d", "svg", "png", "jpg", "webp", "zip", "pdf", "xlsx", "docx", "pptx", "parquet", "log", "tsbuildinfo", "example", "data", "id", "name", "value", "length", "type", "kind", "status", "test", "spec", "config", "local", "next", "only", "skip", "then", "catch", "push", "map", "get", "set", "has", "from", "to", "at", "of", "all", "any", "min", "max"]);
const realTlds = new Set(["dk", "se", "no", "de", "fi", "nl", "fr", "es", "it", "uk", "eu", "com", "org", "net", "io", "co", "app", "dev", "ai", "info", "biz", "me", "us", "ch", "at", "be", "pl", "is", "ee", "lt", "lv", "gl", "fo"]);

const patterns: { kind: string; regex: RegExp; check?: (match: RegExpExecArray) => boolean }[] = [
  {
    kind: "e-mailadresse",
    regex: /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g,
    check: match => !domainSuffixAllowed(match[1], allowedEmailDomains) && !/^\d/.test(match[1]) && !match[0].startsWith("@"),
  },
  {
    kind: "Google Ads-konto-id",
    regex: /\b\d{3}-\d{3}-\d{4}\b|(?:customers\/|GOOGLE_ADS_[A-Z0-9_]*ID[S]?\s*[=:]\s*["']?|ACCOUNTS\s*[=:]\s*["']?)(\d{10})\b/g,
    check: match => !placeholderNumber(match[1] ?? match[0]),
  },
  { kind: "Meta-konto-id", regex: /\bact_(\d{6,})\b|META_ACCOUNT_ID\s*[=:]\s*["']?(\d{6,})/g, check: match => !placeholderNumber(match[1] ?? match[2]) },
  { kind: "GA4-property", regex: /\bproperties\/(\d{6,})\b|GA4_PROPERTY_ID\s*[=:]\s*["']?(\d{6,})/g, check: match => !placeholderNumber(match[1] ?? match[2]) },
  { kind: "GCP-projektnummer", regex: /\bprojects\/(\d{6,})\b/g, check: match => !placeholderNumber(match[1]) },
  { kind: "Cloud Run-adresse", regex: /\b[a-z0-9-]+-(\d{6,})\.[a-z0-9-]+\.run\.app\b/g, check: match => !placeholderNumber(match[1]) },
  {
    kind: "domæne",
    regex: /(?<![@\w.-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24}))(?![A-Za-z0-9_-]*[(@A-Z_])(?![A-Za-z0-9_])/g,
    check: match => {
      const host = match[1].toLowerCase();
      const tld = match[2].toLowerCase();
      if (!realTlds.has(tld) || codeExtensions.has(tld)) return false;
      if (domainSuffixAllowed(host, [...allowedDomainSuffixes, ...webmailDomains])) return false;
      const labels = host.split(".");
      // Kode som `row.data.dk` eller `gate.no` er ikke domæner: kræv et domænelignende navn foran endelsen.
      return labels.length >= 2 && labels.at(-2)!.length >= 3 && !/^(this|window|document|process|env|data|row|item|value|props|config|settings|options|state|params|result|entry|record|request|response|error|event|target|current|self|node|file|path|url|link|fields|values|meta|source|scope|filters|campaign|account|budget|metrics|report|model|draft|form|items|list|map|set|next|gate|i18n|locale|lang|labels|names|messages|text)$/.test(labels.at(-2)!);
    },
  },
];

export function readDenylist(file = ".denylist", env: Readonly<Record<string, string | undefined>> = process.env) {
  const sources = [existsSync(file) ? readFileSync(file, "utf8") : "", env.PRIVATE_DENYLIST ?? ""];
  return [...new Set(sources.join("\n").split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#")).map(term => term.toLowerCase()))];
}

const wordCache = new Map<string, RegExp>();
function wholeWord(term: string) {
  let pattern = wordCache.get(term);
  if (!pattern) {
    pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "u");
    wordCache.set(term, pattern);
  }
  return pattern;
}

export function scanText(file: string, text: string, denylist: readonly string[]): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((content, index) => {
    if (/privacy-check:\s*ignore-line/.test(content)) return;
    const lower = content.toLowerCase();
    for (const term of denylist) {
      const hit = term.startsWith("=") ? wholeWord(term.slice(1)).test(lower) : lower.includes(term);
      if (hit) findings.push({ file, line: index + 1, kind: "denylist" });
    }
    for (const pattern of patterns) {
      pattern.regex.lastIndex = 0;
      for (let match = pattern.regex.exec(content); match; match = pattern.regex.exec(content)) {
        if (!pattern.check || pattern.check(match)) findings.push({ file, line: index + 1, kind: pattern.kind, match: match[0] });
      }
    }
  });
  return findings;
}

function git(args: string[]) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function filesToScan(staged: boolean) {
  const listed = staged
    ? git(["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"])
    : git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
  return listed.split("\0").filter(Boolean).filter(file => !skippedFiles.some(pattern => pattern.test(file)));
}

function read(file: string, staged: boolean) {
  if (staged) return execFileSync("git", ["show", `:${file}`], { maxBuffer: 64 * 1024 * 1024 });
  return existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
}

function main() {
  const staged = process.argv.includes("--staged");
  const denylist = readDenylist();
  const findings: Finding[] = [];
  const files = filesToScan(staged);
  for (const file of files) {
    if (file === ".denylist") {
      findings.push({ file, line: 0, kind: "denylist-filen må ikke committes" });
      continue;
    }
    const content = read(file, staged);
    if (content.includes(0)) continue;
    findings.push(...scanText(file, content.toString("utf8"), denylist));
  }
  const source = existsSync(".denylist") ? ".denylist" : process.env.PRIVATE_DENYLIST ? "PRIVATE_DENYLIST" : "ingen denylist (kun mønstre)";
  if (!findings.length) {
    console.log(`Privatlivskontrol: ${files.length} filer, ${denylist.length} denylist-termer (${source}). Ingen fund.`);
    return;
  }
  console.error(`Privatlivskontrol fandt ${findings.length} mulige lækager:`);
  for (const finding of findings) {
    console.error(`  ${finding.file}:${finding.line}  ${finding.kind}${finding.match ? `  ${finding.match}` : ""}`);
  }
  console.error("Flyt værdien til en miljøvariabel eller Secret Manager. Er fundet opdigtet, så brug akvarium.example eller tilføj `privacy-check: ignore-line` i en kommentar på linjen.");
  process.exitCode = 1;
}

if (process.argv[1]?.endsWith("check-private.ts")) main();
