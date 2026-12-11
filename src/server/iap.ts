// Login via Identity-Aware Proxy (IAP) foran Cloud Run.
//
// IAP logger brugeren ind med Google og sender en signeret JWT i headeren x-goog-iap-jwt-assertion.
// Appen stoler ikke på headere som x-goog-authenticated-user-email alene: den verificerer JWT'ens
// signatur, udsteder, målgruppe (audience) og udløb, og kræver at kontoen enten står på listen over
// navngivne konti eller hører til det tilladte Google Workspace-domæne (hd-claim).
//
// Miljø:
//   AUTH_MODE=iap
//   IAP_AUDIENCE         /projects/<projektnummer>/global/backendServices/<id> (load balancer) eller
//                        /projects/<projektnummer>/locations/<region>/services/<tjeneste> (Cloud Run med IAP direkte)
//   IAP_ALLOWED_DOMAIN   Workspace-domænet, fx akvarium.example (kræver hd-claim)
//   IAP_ALLOWED_EMAILS   navngivne konti, kommasepareret, fx ane@akvarium.example,akvariet@gmail.example
//                        (til konti uden hd-claim, fx private Gmail-konti eller domæner uden Workspace)
//   Mindst én af de to skal være sat. En bruger godkendes, hvis e-mailen står på listen,
//   ELLER hvis hd og e-mailens domæne matcher IAP_ALLOWED_DOMAIN.

import { OAuth2Client } from "google-auth-library";
import { AppError } from "../db/errors";

export const IAP_HEADER = "x-goog-iap-jwt-assertion";
export const IAP_ISSUER = "https://cloud.google.com/iap";

export type IapClaims = { sub?: unknown; email?: unknown; hd?: unknown; iss?: unknown; aud?: unknown };
export type IapVerifier = (assertion: string, audience: string) => Promise<IapClaims>;
export type IapUser = { id: string; email: string; domain: string };

type Env = Readonly<Record<string, string | undefined>>;

export function iapEnabled(env: Env = process.env) {
  return env.AUTH_MODE === "iap";
}

const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const domainPattern = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

export function iapSettings(env: Env = process.env) {
  const audience = env.IAP_AUDIENCE?.trim() ?? "";
  const domain = env.IAP_ALLOWED_DOMAIN?.trim().toLowerCase() ?? "";
  const emailList = env.IAP_ALLOWED_EMAILS?.trim() ?? "";
  if (!/^\/projects\/\d+\/(global\/backendServices|locations\/[a-z0-9-]+\/services|apps)\/[A-Za-z0-9_.-]+$/.test(audience)) {
    throw new AppError("setup_required", "IAP_AUDIENCE skal angive IAP-målgruppen for tjenesten.", 503);
  }
  if (domain && !domainPattern.test(domain)) {
    throw new AppError("setup_required", "IAP_ALLOWED_DOMAIN skal angive ét Google Workspace-domæne.", 503);
  }
  const emails = emailList ? emailList.split(",").map((entry) => entry.trim().toLowerCase()) : [];
  if (emails.some((entry) => !emailPattern.test(entry))) {
    throw new AppError("setup_required", "IAP_ALLOWED_EMAILS skal være en kommasepareret liste af gyldige e-mailadresser.", 503);
  }
  if (!domain && !emails.length) {
    throw new AppError("setup_required", "Angiv IAP_ALLOWED_DOMAIN, IAP_ALLOWED_EMAILS eller begge.", 503);
  }
  return { audience, domain: domain || null, emails: new Set(emails) };
}

let client: OAuth2Client | undefined;

/** Standardverifikation med Googles offentlige IAP-nøgler (cachet af biblioteket). */
export const googleIapVerifier: IapVerifier = async (assertion, audience) => {
  client ??= new OAuth2Client();
  const { pubkeys } = await client.getIapPublicKeysAsync();
  const ticket = await client.verifySignedJwtWithCertsAsync(assertion, pubkeys, audience, [IAP_ISSUER]);
  return (ticket.getPayload() ?? {}) as IapClaims;
};

const denied = (message: string) => new AppError("authentication_required", message, 401);

export async function iapUser(request: Request, env: Env = process.env, verify: IapVerifier = googleIapVerifier): Promise<IapUser> {
  const { audience, domain, emails } = iapSettings(env);
  const assertion = request.headers.get(IAP_HEADER);
  if (!assertion || assertion.length > 8192 || assertion.split(".").length !== 3) {
    throw denied("Åbn appen via virksomhedens login. Forespørgslen kom ikke gennem IAP.");
  }
  let claims: IapClaims;
  try {
    claims = await verify(assertion, audience);
  } catch {
    throw denied("Login kunne ikke bekræftes. Log ind igen.");
  }
  if (claims.iss !== undefined && claims.iss !== IAP_ISSUER) throw denied("Login kunne ikke bekræftes. Log ind igen.");
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  const hd = typeof claims.hd === "string" ? claims.hd.toLowerCase() : "";
  if (typeof claims.sub !== "string" || !claims.sub || !email) throw denied("Login mangler bruger-id.");
  const byEmail = emails.has(email);
  const byDomain = domain !== null && hd === domain && email.endsWith(`@${domain}`);
  if (!byEmail && !byDomain) {
    throw new AppError("owner_forbidden", "Kontoen har ikke adgang til appen.", 403);
  }
  return { id: `iap-${claims.sub.replace(/^accounts\.google\.com:/, "")}`, email, domain: email.slice(email.lastIndexOf("@") + 1) };
}
