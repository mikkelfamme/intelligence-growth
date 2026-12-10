import { GoogleAuth, OAuth2Client } from "google-auth-library";
import { SourceError, failUnconfigured, type SourceRuntime } from "./source-contract";

export const BIGQUERY_READ_SCOPE = "https://www.googleapis.com/auth/bigquery";
export const SEARCH_CONSOLE_READ_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
export const GOOGLE_ADS_SCOPE = "https://www.googleapis.com/auth/adwords";

const adcClients = new Map<string, GoogleAuth>();
let adsClient: OAuth2Client | undefined;
let adsConfiguration: { id: string; secret: string; refreshToken: string } | undefined;

export async function googleAccessToken(scope: string, runtime: SourceRuntime) {
  try {
    if (runtime.accessToken) return await runtime.accessToken(scope);
    const env = runtime.env ?? process.env;
    if (scope === GOOGLE_ADS_SCOPE) {
      const id = env.GOOGLE_ADS_CLIENT_ID;
      const secret = env.GOOGLE_ADS_CLIENT_SECRET;
      const refreshToken = env.GOOGLE_ADS_REFRESH_TOKEN;
      if (!id || !secret || !refreshToken) {
        return failUnconfigured("Opsæt Google Ads OAuth-klient og refresh token på serveren.");
      }
      if (id !== adsConfiguration?.id || secret !== adsConfiguration.secret || refreshToken !== adsConfiguration.refreshToken) {
        adsClient = new OAuth2Client(id, secret);
        adsClient.setCredentials({ refresh_token: refreshToken });
        adsConfiguration = { id, secret, refreshToken };
      }
      const { token } = await adsClient!.getAccessToken();
      if (!token) throw new Error();
      return token;
    }
    let auth = adcClients.get(scope);
    if (!auth) {
      auth = new GoogleAuth({ scopes: [scope] });
      adcClients.set(scope, auth);
    }
    const token = await auth.getAccessToken();
    if (!token) throw new Error();
    return token;
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw new SourceError("invalid_credentials", "Google-runtimeidentiteten kunne ikke udstede en adgangstoken.", 401);
  }
}
