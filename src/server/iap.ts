// Login via Identity-Aware Proxy (IAP) foran Cloud Run.
//
// IAP logger brugeren ind med Google og sender en signeret JWT i headeren x-goog-iap-jwt-assertion.
// Appen stoler ikke på headere som x-goog-authenticated-user-email alene: den verificerer JWT'ens
// signatur, udsteder, målgruppe (audience) og udløb, og kræver at kontoen hører til det tilladte
// Google Workspace-domæne (hd-claim).
//
// Miljø:
//   AUTH_MODE=iap
//   IAP_AUDIENCE         /projects/<projektnummer>/global/backendServices/<id> (load balancer) eller
//                        /projects/<projektnummer>/locations/<region>/services/<tjeneste> (Cloud Run med IAP direkte)
//   IAP_ALLOWED_DOMAIN   Workspace-domænet, fx akvarium.example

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

export function iapSettings(env: Env = process.env) {
  const audience = env.IAP_AUDIENCE?.trim() ?? "";
  const domain = env.IAP_ALLOWED_DOMAIN?.trim().toLowerCase() ?? "";
  if (!/^\/projects\/\d+\/(global\/backendServices|locations\/[a-z0-9-]+\/services|apps)\/[A-Za-z0-9_.-]+$/.test(audience)) {
    throw new AppError("setup_required", "IAP_AUDIENCE skal angive IAP-målgruppen for tjenesten.", 503);
  }
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) {
    throw new AppError("setup_required", "IAP_ALLOWED_DOMAIN skal angive ét Google Workspace-domæne.", 503);
  }
  return { audience, domain };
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
  const { audience, domain } = iapSettings(env);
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
  if (hd !== domain || !email.endsWith(`@${domain}`)) {
    throw new AppError("owner_forbidden", "Kontoen hører ikke til virksomhedens Google Workspace.", 403);
  }
  return { id: `iap-${claims.sub.replace(/^accounts\.google\.com:/, "")}`, email, domain };
}
