# Fra Windows-opstart til Cloud Run

Planen for etape 6. **Intet er slettet endnu.** Den lokale Windows-opstart virker, indtil Cloud Run kører i drift og trinene herunder er kontrolleret. Sletningen kræver en udtrykkelig godkendelse.

## 1. Hvad den lokale opstart gør i dag

| Del | Filer | Erstattes af |
|---|---|---|
| Starter app, worker og PostgreSQL på brugerens pc | `scripts/start-windows.cmd`, `scripts/desktop-runtime.mjs`, `scripts/desktop-child.mjs` | Cloud Run-tjenesten (`deploy/cloudrun/service.yaml`) |
| Henter Node, pnpm og PostgreSQL til en lokal cache | `scripts/windows-tool-cache.mjs`, `scripts/local-postgres-init.mjs` | Containerbilledet (`Dockerfile`) |
| Åbner demoen på Windows | `scripts/open-demo-windows.mjs` | Demo på Cloud Run eller `scripts/local.sh demo` for udviklere |
| Login med engangskode fra opstartsscriptet | Desktop-delen af `src/server/auth.ts` (`desktopSettings`, `redeemBrowserWorkspace`, `/auth/desktop-browser`) | IAP (`AUTH_MODE=iap`) |
| Lokal database | PostgreSQL på pc'en | Cloud SQL for PostgreSQL. Det samme skema og de samme migrationer |
| Baggrundsjob (synkronisering, regler, backup) | `src/server/worker.ts`, `src/server/queue.ts` (pg-boss) | Cloud Run Job `growth-worker` med `--once`, startet dagligt af Cloud Scheduler. Se afsnit 3 |

## 2. Rækkefølge

Hvert trin har et kontrolpunkt. Gå først videre, når kontrolpunktet er opfyldt.

1. **Cloud SQL og hemmeligheder.** Opret en PostgreSQL-instans i EU og nøglerne i Secret Manager (navnene står i `deploy/cloudrun/service.yaml`). Kør `pnpm db:migrate` mod den nye database.
   *Kontrol:* `GET /api/health` svarer `ok` fra en testrevision.
   Byg med `docker build --target web` (Dockerfilens sidste mål er workeren). Migrationen kan køre som Cloud Run-job med samme image: `node node_modules/tsx/dist/cli.mjs scripts/migrate.ts`. Både build, migration og opstart med `PORT=8080` er afprøvet lokalt mod en tom PostgreSQL.
2. **Flyt data.** Den lokale Windows-app kører som `development`, og skyen kører som `production`. Gendannelsen skal derfor have valget `--convert-from=development`. Det retter databasens identitet og `data_mode` i alle tabeller i én transaktion. Demo- og testbackups kan aldrig flyttes til `production`.
   - Tag en krypteret backup lokalt (Indstillinger → Sikkerhedskopi → Start krypteret backup). Filen lægges i `%LOCALAPPDATA%\IntelligenceGrowth\Data\Workspace\store\backups`, og nøglen `backupKey` står i `database-settings.json` i mappen `store`.
   - Gendan i en ny, tom database på Cloud SQL-instansen gennem Cloud SQL Auth Proxy. Kør `scripts/restore.ts` i worker-imaget (`docker build --target worker`), fordi det har både Node og `pg_restore` 18.
   - Flyt også `identityKey` til Secret Manager som `IDENTITY_HMAC_KEY`, hvis der er importeret billet- eller ordredata. Ellers matcher pseudonymiserede kunder ikke længere.
   - Afprøvet lokalt: en PostgreSQL 18-backup fra `development` blev gendannet i PostgreSQL 17 som `production`.
   *Kontrol:* Antallet pr. registreringstype i skyen svarer til den lokale app (Handlinger, Kampagner, Noter).
3. **Deploy webtjenesten** med `HISTORY_SOURCE=postgres` og uden `LIVE_SOURCES`. Det er den samme opførsel som lokalt.
   *Kontrol:* Forsiden viser de samme tal for i går som den lokale app.
4. **IAP.** Slå IAP til, og sæt `AUTH_MODE=iap`. Sæt `IAP_ALLOWED_EMAILS` til de navngivne konti, kommasepareret (fx `ane@akvarium.example,akvariet@gmail.example`), og/eller `IAP_ALLOWED_DOMAIN` til et Workspace-domæne. Konti uden `hd`-claim, fx private Gmail-konti, kan kun komme ind via `IAP_ALLOWED_EMAILS`. Giv de samme konti rollen *IAP-secured Web App User*.
   *Kontrol:* De to navngivne konti kommer ind. En anden Google-konto bliver afvist. Et direkte kald til run.app-adressen uden IAP bliver afvist.
5. **Forudberegnet historik.** Opret `agg_daily_kpi` og den planlagte forespørgsel (`deploy/bigquery/agg_daily_kpi.sql`), og skift til `HISTORY_SOURCE=bigquery`.
   *Kontrol:* Tallene for de seneste 14 dage er de samme som i trin 3, inden for afrunding. `history`-trinnet i `Server-Timing` er under 1 sekund ved første kald.
6. **Live-tal.** Sæt `LIVE_SOURCES=ga4,google_ads,meta`.
   *Kontrol:* »I dag« på forsiden stemmer med GA4 Realtime, Google Ads og Meta Ads Manager, inden for kildernes egen forsinkelse. Grants-kontoen er ikke med.
7. **Worker.** Se afsnit 3.
   *Kontrol:* En planlagt synkronisering kører færdig, og en backup ender i backupdestinationen.
8. **To uger parallelt.** Den lokale app bruges kun til at læse. Afvigelser noteres.
   *Kontrol:* Ingen uforklarede afvigelser.
9. **Sletning** efter godkendelse (afsnit 4).

## 3. Baggrundsjob

Workeren kører synkroniseringer, regler, modelkørsler, eksport og backup via pg-boss i PostgreSQL. Den har ingen HTTP-port og skal køre konstant. Mulighederne er:

| Mulighed | Fordel | Ulempe |
|---|---|---|
| **A. Behold workeren som én altid kørende instans** (Dockerfile-målet `worker`), fx som Cloud Run worker pool eller på en lille VM | Ingen kodeændring. Afprøvet | Koster en instans døgnet rundt. Kontrollér, at den valgte Cloud Run-type er tilgængelig i regionen |
| **B. Cloud Scheduler + Cloud Run Jobs** | Betaler kun for kørselstid | Hændelser og gæsterejsetrin behandles én gang dagligt i stedet for hvert kvarter/minut. Køen ligger stadig i PostgreSQL |
| **C. Lad BigQuery overtage synkroniseringen** | Martet indlæses allerede uden for appen. Appen behøver ikke kopiere data | Lokale funktioner, der læser fra PostgreSQL-fakta, skal flyttes til BigQuery først |

**Valgt (2.0.11): B.** Workeren har tilstanden »kør forfaldne job og stop« (`--once`). Cloud Scheduler starter den som Cloud Run Job kl. 09.00 Europe/Copenhagen, og knapperne i appen starter den efter behov (`APP_RUNNER=cloud-run-job`). Den første fulde synkronisering startes manuelt efter deploy. Kommandoer, IAM-roller og hvad once-tilstanden ændrer står i OPERATIONS.md › Cloud Run Job. A virker stadig uændret, også lokalt (`pnpm worker`).

C kan stadig komme bagefter. Når historikken og dagens tal kommer fra BigQuery og live-API'erne, er det meste af synkroniseringen overflødig.

## 4. Sletteliste

Filerne slettes først efter trin 8 og en udtrykkelig godkendelse. Testene for de samme dele slettes samtidig, så testsuiten forbliver grøn.

**Scripts**
- `scripts/start-windows.cmd`
- `scripts/desktop-runtime.mjs`
- `scripts/desktop-child.mjs`
- `scripts/windows-tool-cache.mjs`
- `scripts/local-postgres-init.mjs`
- `scripts/open-demo-windows.mjs`

**Tests**
- `tests/unit/desktop-runtime.test.mjs`
- `tests/unit/windows-tool-cache.test.mjs`
- `tests/unit/local-postgres-init.test.mjs`
- `tests/integration/desktop-auth.test.ts`
- `tests/security/desktop-browser.test.ts`

**Kode, der skal ændres (ikke slettes som filer)**
- `src/server/auth.ts`: desktop-tilstanden (`desktopSettings`, `requireDesktopRequest`, `browserWorkspace`, `redeemBrowserWorkspace`). OIDC-login kan blive som alternativ til IAP.
- `app/auth/desktop-browser/route.ts`: slettes sammen med desktop-tilstanden.
- `src/ui/workspace.tsx`, `src/ui/primitives.tsx`, `src/server/workspace-service.ts`: tekster og knapper, der henviser til Start-Arbejdsrum.cmd.
- `package.json`: scripts, der kun bruges af Windows-opstarten.
- `docs/OPERATIONS.md`, `README.md`: afsnit om Windows-opstart erstattes af en henvisning til denne fil og `docs/ARCHITECTURE.md`.

**Bevares**
- `scripts/local.sh` (demo, e2e og udvikling på Linux og macOS).
- `src/server/worker.ts` og `src/server/queue.ts`. De kører nu som Cloud Run Job (afsnit 3, mulighed B).
- `scripts/migrate.ts`, `scripts/backup.ts`, `scripts/restore.ts`, `scripts/seed.ts`.

## 5. Beslutninger, der venter

- Hvilken Google Cloud-region og hvilket projekt tjenesten skal ligge i.
- Mulighed A, B eller C for baggrundsjob.
- Om OIDC-login skal bevares som alternativ til IAP.
- Hvornår den lokale database må slettes på pc'en (efter trin 8 og en kontrolleret backup).
