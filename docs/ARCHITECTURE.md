# Arkitektur (version 2.0.5)

Målet er en browserapp på Google Cloud Run, som svarer hurtigt. Historikken kommer fra små, forudberegnede tabeller og dagens tal fra kildernes API'er. Status er markeret for hver del: **implementeret**, **testet**, **liveverificeret** eller **afventer adgang**.

```
Browser ── IAP (Google-login, navngivne konti og/eller ét Workspace-domæne) ── Cloud Run: Next.js web + API
                                                        │
                ┌───────────────────────────────────────┼─────────────────────────────┐
                │                                       │                             │
   Historik til og med i går              Dagens tal (cache 3 min)        Appens tilstand
   BigQuery: agg_daily_kpi                GA4 Data API (pr. time)         PostgreSQL (Cloud SQL):
   (opdateres af planlagt                 Google Ads API (segments.hour)  handlinger, noter,
   forespørgsel fra martets views)        Meta Marketing API (timer)      indstillinger, revision
                │                                       │
   QA-views: kildernes friskhed           Nøgler i Secret Manager
```

## Dele og status

| Del | Fil | Status |
|---|---|---|
| Forsidens dagsbrief `GET /api/v1/today` med svartider pr. trin | `src/server/today.ts` | Implementeret og testet (unit og e2e) |
| Cache med deling af samtidige kald, ingen cache af fejl | `src/data/cache.ts` | Implementeret og testet |
| Live-kilder: GA4, Google Ads (uden Grants-kontoen), Meta | `src/data/providers.ts` | Implementeret og testet med opdigtede svar. **Afventer adgang**: ikke kørt mod de rigtige API'er fra appen |
| Historik fra BigQuery (`HISTORY_SOURCE=bigquery`) | `src/data/history.ts` | Implementeret og testet med opdigtede svar. **Afventer**: tabellen skal oprettes |
| Forudberegnet dagstabel | `deploy/bigquery/agg_daily_kpi.sql` | Skabelon. Kildetabellernes kolonner er kontrolleret mod martet. Selve MERGE er ikke kørt |
| IAP-login (`AUTH_MODE=iap`) | `src/server/iap.ts`, `src/server/auth.ts` | Implementeret og testet med opdigtede tokens. **Afventer**: IAP skal sættes op |
| Cloud Run-tjeneste | `deploy/cloudrun/service.yaml`, `Dockerfile` (mål `web`) | Skabelon. Ikke deployet |

Demo og test bruger altid PostgreSQL og opdigtede tal for Akvariet, uanset `HISTORY_SOURCE` og `LIVE_SOURCES`.

## Hvorfor en forudberegnet tabel

Martet består næsten kun af views. En forespørgsel på fem dages nøgletal direkte mod views scannede omkring 1,7 GB under undersøgelsen. Det tager sekunder og koster penge ved hver sidevisning. `agg_daily_kpi` har én række pr. dag. Appens forespørgsel har et byteloft på 50 MB (`HISTORY_MAX_BYTES`), så BigQuery afviser den, hvis den ved en fejl peger på et tungt view.

Den planlagte forespørgsel genberegner de seneste 40 dage. Kør den efter kildernes egne indlæsninger, fx kl. 07 og kl. 11. GA4 ligger normalt to dage bagud i martet, og derfor kommer i går fra live-laget, indtil martet har dagen.

## Live-tal for i dag

`LIVE_SOURCES=ga4,google_ads,meta` slår kilderne til. En kilde bruges kun, når dens id'er og nøgler også er sat:

| Kilde | Kræver | Henter |
|---|---|---|
| GA4 | `GA4_PROPERTY_ID` (eller `WORKSPACE_GA4_PROPERTY_ID`) og runtime-identitet med læseadgang | `purchaseRevenue`, `transactions` pr. dato og time for i går og i dag |
| Google Ads | `GOOGLE_ADS_DEVELOPER_TOKEN`, OAuth-nøgler, `GOOGLE_ADS_ACCOUNT_IDS` (ellers kontiene i `WORKSPACE_GOOGLE_ADS_ACCOUNTS`) | `cost_micros`, `clicks`, `impressions` pr. dato og time. Konti med rollen `grants` og `LIVE_EXCLUDED_GOOGLE_ADS_ACCOUNTS` udelades |
| Meta | `META_ACCOUNT_ID`, `META_ACCESS_TOKEN` | `spend`, `clicks`, `impressions` pr. dag og time i annoncekontoens tidszone |

Hver kilde giver to tal: i dag indtil nu og i går til samme klokkeslæt (afsluttede timer). Forsiden sammenligner derfor ikke en halv dag med en hel. Svar caches i 3 minutter. Fejler én kilde, vises de andre, og status bliver »delvis«. Tal fra en kilde, der fejler, vises aldrig som 0.

## Login med IAP

1. Læg Cloud Run-tjenesten bag en HTTPS-load balancer, eller slå IAP til direkte på Cloud Run.
2. Slå IAP til, og giv rollen *IAP-secured Web App User* til de konti, en gruppe eller Workspace-domænet, der må logge ind.
3. Sæt `AUTH_MODE=iap`, `IAP_AUDIENCE` og mindst én af:
   - `IAP_ALLOWED_EMAILS`: navngivne Google-konti, kommasepareret, fx `ane@akvarium.example,akvariet@gmail.example`. Listen trimmes, gøres til små bogstaver og valideres ved opstart; en ugyldig adresse giver `setup_required`.
   - `IAP_ALLOWED_DOMAIN`: ét Google Workspace-domæne, fx `akvarium.example`.

   Er ingen af dem sat, svarer appen `setup_required`.

Appen verificerer IAP's signerede JWT (`x-goog-iap-jwt-assertion`): signatur, udsteder, målgruppe og udløb. Derefter godkendes kontoen, hvis e-mailen står præcis på `IAP_ALLOWED_EMAILS`, eller hvis både `hd`-claim og e-mailens domæne matcher `IAP_ALLOWED_DOMAIN`. Private Gmail-konti og domæner uden Workspace har intet `hd`-claim og skal derfor stå på listen. Andre konti afvises med 403 `owner_forbidden`. Headere som `x-goog-authenticated-user-email` bliver ikke brugt alene. »Log ud« sender brugeren til IAP's `/_gcp_iap/clear_login_cookie`. Ingress står til `internal-and-cloud-load-balancing`, så tjenesten ikke kan nås uden om IAP.

### Visningsnavn

Under IAP kommer navnet i menuen fra `WORKSPACE_USERS` (`e-mail:navn,…`). Står brugeren ikke på listen, vises e-mailadressens lokale del. E-mailen er den, IAP's verificerede JWT indeholder. Uden IAP (lokal app, demo og test) bruges `WORKSPACE_OWNER_NAME`. Appen har intet hardkodet navn.

Alle brugere deler data og indstillinger. Undtagelsen er forberedte Google Ads-ændringer, som kun kan godkendes af den bruger, der forberedte dem (`iap-<sub>`). Den lokale app, demo og test bruger det neutrale id `<tilstand>-owner`.

## Organisationens værdier

Koden indeholder kun opdigtede værdier for den fiktive virksomhed »Akvariet«. Alt organisationsspecifikt læses fra miljøvariabler (`src/config/workspace.ts`, `src/config/google-ads-accounts.ts`, `src/config/users.ts`) eller fra Secret Manager:

- **Google Ads-konti:** `WORKSPACE_GOOGLE_ADS_ACCOUNTS="id:navn:rolle,…"` med et valgfrit antal konti. Rollen `primary` bærer konverteringshandlingerne, `grants` holdes adskilt fra kontant forbrug og live-tal, `standard` er resten. Uden listen bruges de ældre `WORKSPACE_GOOGLE_ADS_B2C_ID`, `…_B2B_ID` og `…_GRANTS_ID`; uden nogen af dem tre opdigtede demokonti. Brugerfladen får listen fra `/api/v1/system` (`googleAdsAccounts`).
- **Brugere:** `IAP_ALLOWED_EMAILS` og `WORKSPACE_USERS`.
- **Kontrol:** `pnpm check:private` (pre-commit og GitHub-workflow) fejler ved termer fra en lokal `.denylist` eller ved noget, der ligner rigtige e-mails, konto-id'er og domæner.

Sådan sættes værdierne i Cloud Run: se [OPERATIONS.md › Organisationens værdier i Cloud Run](OPERATIONS.md#organisationens-værdier-i-cloud-run).

## Svartider

Alle API-svar har `Server-Timing` med trin (`history`, `live`, `app`). Kald over 800 ms logges som `slow_request`.

Målt 11.12.2026 på produktionsbuildet i demo (lokal PostgreSQL, samme maskine, opdigtede tal):

| Kald | Første kald | Efterfølgende |
|---|---|---|
| `GET /api/v1/today` | 70 ms i appen (historik 54 ms) | 1–1,5 ms (cache) |
| `GET /api/v1/overview` | 66 ms | 44–45 ms |
| `GET /api/v1/system` | 5 ms | 5 ms |
| Siden `/overview` til dagsbriefen er synlig i browseren | 0,9 s | 0,3–0,9 s |

Tallene er ikke målt på Cloud Run. Når tjenesten kører, måles det samme dér, og live-trinnet tilføjes (forventet 0,3–1 s ved første kald efter cache-udløb, fordi de tre kilder kaldes samtidig).

## Udfasning af den lokale Windows-opstart

`scripts/desktop-*`, `scripts/start-windows.cmd` og den lokale PostgreSQL bevares, indtil Cloud Run kører i drift. Planen står i [MIGRATION.md](MIGRATION.md).
