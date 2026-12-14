# Privat drift

## Opstart fra en tom installation

Brug en ny projektmappe og en tom PostgreSQL-database. Installér med **pnpm install --frozen-lockfile** og **uv sync --project analytics --locked --python 3.12**. **pnpm run setup** automatiserer installation, migration og seed i den lokale demo. **pnpm run doctor** kontrollerer de lokale værktøjer.

Produktion kører som en Next.js Node-server og en separat TypeScript-worker med det låste Pythonmiljø. Brug separate databaser og credentials for produktion og demo. Produktionsopsætningen kræver en HTTPS-adresse, OIDC-konfiguration og dedikeret adgang til projektets egen database.

Med Compose sættes APP_MODE=production, APP_BASE_URL, GROWTH_DB_NAME=intelligence_production, GROWTH_DB_PASSWORD og GROWTH_RUNTIME_ENV gennem miljøets secretlager og konfiguration. Brug variablerne i .env.example og en stærk URL-sikker databaseadgangskode. Sæt GROWTH_BACKUP_MOUNT til en uafhængig backupdisk. Bind webporten til en privat HTTPS-proxy med korrekt Host og forwarding. Web og database er bundet til loopback på værten.

~~~sh
docker compose --profile app up --build -d
~~~

Migrationscontaineren afsluttes efter validering og migration. Web og worker starter efter den. GET /api/health aflæser databasehelbred. GET /api/v1/system viser worker, migration, kilder, jobtilstand og backup. GET /api/v1/openapi beskriver private endepunkter og valideringsskemaer. [Database, OIDC og restore](OPERATIONS-DB.md)

## Jobs og afstemning

Jobbet oprettes i samme PostgreSQL-transaktion som dets pg-boss-levering. Worker vedligeholder en lejekontrakt, et heartbeat og forsøgstal. Jobstatus og resultat kan læses efter genindlæsning. Efter workerstop omsendes forældreløse jobs med samme app-id og en ny kølevering. Afbrydelse markerer jobtilstanden og stopper en kørende Pythonproces på næste heartbeat.

Leverandørfejl med retry-mulighed får begrænsede forsøg med backoff og jitter. En leverandørs Retry-After bruges som nedre grænse. 401 og 403 kræver opsætning. Et eksternt skrivekald med ukendt resultat journalføres til afstemning. En kildefejl bevarer det senest publicerede snapshot.

| Standardaktivitet | Lokal plan i Europe/Copenhagen |
| --- | --- |
| Aggregerede, aktiverede kilder | Hver dag fra kl. 09.00. Særskilt bredere vindue om søndagen. |
| Klaviyo-events | Hvert kvarter, når forbindelsen er aktiveret. |
| Forfaldne gæsterejsetrin | Hvert minut ved aktiveret ekstern automation. |
| Regler efter snapshot | Efter publicering og via manuel genberegning. |
| Backup og udløbne importer | Dagligt fra kl. 02.15, når nøgle og backupmappe er konfigureret. |

Planer bruger forretningsdato og UTC-baseret minut for gentagelsessikker kørsel på tværs af sommertid. Indstillingerne syncMinute, backupMinute og eventIntervalMinutes hører til operations_policy. Kilder har individuelle lookback-indstillinger.

## Ressourcer og opbevaring

BigQuery har loft pr. forespørgsel, tørkørsel og atomisk reservation af daglige bytes. Providerfrekvens og AI-token- og prislofter konfigureres særskilt. Modelkøen bruger en separat samtidighedsgrænse.

Store uploadfiler krypteres før kølagring. Forhåndsvisninger udløber efter 24 timer. Udløbne payloads fjernes fra afsluttede importjobs ved vedligeholdelse. Downloadlinks kræver ejeradgang. Logs bruger request- og job-id'er og fejlkoder. [Opbevaring og HMAC](OPERATIONS-DB.md)

Kør **pnpm run test:restore** til en ny database. Kontrollen sammenligner checksum for tabeller og artefakter, genåbner en Meridian-posterior og genberegner et gemt scenarie. En særskilt øvelse i det valgte hostingmiljø skal dokumentere opnået RPO og RTO.

På et netværk med administreret TLS-proxy kan Dockerbygningen bruge miljøets godkendte CA som en midlertidig BuildKit-secret. Ingen ekstra CA kopieres til slutbillederne, og certifikatkontrollen er aktiv gennem installationen.

~~~sh
docker build --secret id=build_ca,src=/sti/til/godkendt-ca-bundle.crt --target web .
docker build --secret id=build_ca,src=/sti/til/godkendt-ca-bundle.crt --target worker .
~~~

## Organisationens værdier i Cloud Run

Repoet er offentligt og indeholder kun opdigtede værdier (»Akvariet«, `akvarium.example`). Rigtige konto-id'er, e-mailadresser, navne og domæner sættes kun på Cloud Run-tjenesten: som miljøvariabler eller som hemmeligheder i Secret Manager. Skabelonen er `deploy/cloudrun/service.yaml`, og den fulde liste står i `.env.example`.

| Variabel | Format | Bemærkning |
| --- | --- | --- |
| `IAP_ALLOWED_EMAILS` | `e-mail,e-mail` | Navngivne konti, der må logge ind. Se ARCHITECTURE.md › Login med IAP. |
| `IAP_ALLOWED_DOMAIN` | `domæne` | Kun til Workspace-konti med `hd`-claim. Kan være tom, når listen er sat. |
| `WORKSPACE_USERS` | `e-mail:navn,e-mail:navn` | Navnet i menuen. Uden listen vises e-mailens lokale del. |
| `WORKSPACE_OWNER_NAME` | `navn` | Navnet i den lokale app, demo og test (ikke under IAP). |
| `WORKSPACE_GOOGLE_ADS_ACCOUNTS` | `id:navn:rolle,…` | Valgfrit antal konti. Rolle: `primary`, `standard` (standard) eller `grants`. Erstatter `WORKSPACE_GOOGLE_ADS_B2C_ID`, `…_B2B_ID` og `…_GRANTS_ID`, som stadig virker, når listen ikke er sat. |
| Øvrige `WORKSPACE_*` | se `.env.example` | BigQuery-projekt, GA4, Meta, Search Console, domæner. |

**Roller for Google Ads-konti.** `primary` er kontoen med købs- og butiksbesøgskonverteringerne (`WORKSPACE_GOOGLE_ADS_PURCHASE_ACTION_ID` og `…_STORE_VISITS_ACTION_ID`). Uden en `primary` bruges den første konto, der ikke er Grants. `grants` holdes adskilt fra kontant forbrug, kan ikke få planlagt kontante budgetændringer og indgår ikke i dagens live-tal. Konti vises med navnet fra listen. Navn og id kan tilpasses under Indstillinger › Kampagner; tilpasningen følger kontoens nøgle, som er navnet med små bogstaver (»B2C« → `b2c`). Skifter du navnet i listen, gælder en tidligere tilpasning ikke længere.

**I Cloud Console.** Cloud Run › tjenesten › *Rediger og implementer ny revision* › fanen *Variabler og hemmeligheder* › *Tilføj variabel*. Skriv værdien præcis som i tabellen, med kommaer. Klik *Implementer*.

**Med gcloud.** `--update-env-vars` bruger komma som skilletegn, så værdier med kommaer kræver et andet skilletegn. `^;^` foran sætter det til semikolon:

~~~sh
gcloud run services update <tjeneste> --region <region> \
  --update-env-vars '^;^IAP_ALLOWED_EMAILS=ane@akvarium.example,akvariet@gmail.example;WORKSPACE_USERS=ane@akvarium.example:Ane Akvarist,akvariet@gmail.example:Akvariet;WORKSPACE_GOOGLE_ADS_ACCOUNTS=111-111-1111:Billetter:primary,444-444-4444:Grants:grants'
~~~

Brug ikke `--env-vars-file` til enkelte ændringer: den erstatter alle tjenestens miljøvariabler.

**Som hemmelighed.** E-mailadresser og navne er personoplysninger. Vil du begrænse, hvem i projektet der kan se dem, så læg dem i Secret Manager i stedet for som almindelige variabler. En variabel kan ikke både være almindelig og hemmelighed, så fjern den almindelige først:

~~~sh
printf '%s' 'ane@akvarium.example,akvariet@gmail.example' | gcloud secrets create growth-iap-allowed-emails --data-file=-
gcloud secrets add-iam-policy-binding growth-iap-allowed-emails --member serviceAccount:<runtime-identitet> --role roles/secretmanager.secretAccessor
gcloud run services update <tjeneste> --region <region> --remove-env-vars IAP_ALLOWED_EMAILS
gcloud run services update <tjeneste> --region <region> --update-secrets IAP_ALLOWED_EMAILS=growth-iap-allowed-emails:latest
~~~

*Kontrol:* Åbn appen via IAP. Menuen viser dit navn fra `WORKSPACE_USERS`. Under Indstillinger › Kampagner står de konfigurerede Google Ads-konti. En fejl i en af listerne får appen til at melde manglende opsætning med variablens navn og kontoens nummer i listen; Cloud Run-loggen har samme besked (`workspace_config_invalid` for kontolisten).

## BigQuery i Cloud Run

Appen læser BigQuery to steder, og de har hver sit sæt variabler. Sæt begge på tjenesten med de samme værdier. Skabelonen i `deploy/cloudrun/service.yaml` har dem med pladsholderne `${BIGQUERY_PROJECT}`, `${BIGQUERY_DATASET}` og `${BIGQUERY_REGION}`.

| Variabel | Eksempel | Bruges af |
| --- | --- | --- |
| `BIGQUERY_PROJECT_ID` | `akvariet-data` | Datakilden BigQuery (Datakilder › BigQuery). Projektet med datasættet. Forespørgslerne kører også her. |
| `BIGQUERY_DATASET` | `marketing_mart` | Datakilden. Med værdien `marketing_mart` læses de faste mart-views. |
| `BIGQUERY_LOCATION` | `EU` | Datakilden. Skal være datasættets placering (BigQuery › datasættet › *Detaljer* › *Dataplacering*). Forkert placering giver »not found«. |
| `BIGQUERY_MAX_BYTES_PER_QUERY` | `104857600` | Datakilden. Loft pr. forespørgsel i bytes (100 MB). Uden loft synkroniseres der ikke. |
| `BIGQUERY_DAILY_BYTES_LIMIT` | `2147483648` | Datakilden. Dagligt loft i bytes (2 GB). |
| `BIGQUERY_USE_ADC` | `true` | Datakilden. Bruger tjenestekontoen som identitet. Ingen nøglefil. |
| `WORKSPACE_BIGQUERY_PROJECT` | `akvariet-data` | Historikken til og med i går (`HISTORY_SOURCE=bigquery`). |
| `WORKSPACE_BIGQUERY_DATASET` | `marketing_mart` | Historikken. |
| `WORKSPACE_BIGQUERY_REGION` | `EU` | Historikken. Samme placering som ovenfor. |

Den lokale app (`GROWTH_WORKSPACE_LIVE_SOURCES=true`) bruger kun `WORKSPACE_BIGQUERY_*` og din egen Google-login. Lofterne er her faste: 100 MB pr. forespørgsel og 2 GB pr. dag.

**IAM-roller til tjenestekontoen `growth-web`.** Appen læser kun og skriver aldrig til BigQuery. Disse roller skal en administrator give. Appen giver ikke selv roller.

| Rolle | Hvor | Hvorfor |
| --- | --- | --- |
| BigQuery Data Viewer (`roles/bigquery.dataViewer`) | På datasættet, fx `marketing_mart`. Er views i datasættet bygget på tabeller i andre datasæt, så også på dem, eller gør views til *autoriserede views*. | Læse tabelbeskrivelser og rækker. |
| BigQuery Job User (`roles/bigquery.jobUser`) | På projektet i `BIGQUERY_PROJECT_ID` | Køre forespørgsler og tørkørsler. Forespørgsler faktureres til dette projekt. |

BigQuery Read Session User er ikke nødvendig, fordi appen bruger REST-API'et, ikke Storage Read API. Har tjenestekontoen ikke Job User, svarer BigQuery 403 `bigquery.jobs.create`. Mangler Data Viewer, svarer BigQuery 403 eller 404 på tabellen.

I Cloud Console: BigQuery › Explorer › datasættet › *Del* › *Tilføj principal* › tjenestekontoens e-mail › rollen *BigQuery Data Viewer*. Projektrollen: IAM og administration › IAM › *Giv adgang* › samme e-mail › *BigQuery Job User*. Med gcloud (kun for en administrator):

~~~sh
gcloud projects add-iam-policy-binding <projekt> --member serviceAccount:<growth-web-konto> --role roles/bigquery.jobUser
bq add-iam-policy-binding --member serviceAccount:<growth-web-konto> --role roles/bigquery.dataViewer <projekt>:<datasæt>
~~~

**Når BigQuery svarer uventet.** Afviger et svar fra den låste kontrakt, står afvigelsen i fejlbeskeden i appen, fx »Afvigelse: rows.0.f: invalid_type (forventet array, fik object)«. Cloud Run-loggen (eller konsollen lokalt) har en linje med `"event":"source_contract_violation"`. Linjen har kontrakten, trinnet (`dry_run`, `query`, `poll`, `page`, `table_metadata`), stier, fejlkoder, forventede og faktiske typer, navnene på svarets felter og `jobReference`/`jobComplete`. Den har aldrig værdier eller rækker. Find den i Cloud Console › Logging › Logs Explorer med `jsonPayload.event="source_contract_violation"` eller `textPayload:"source_contract_violation"`.

*Kontrol:* Datakilder › BigQuery › *Synkronisér*. Seneste kørsel er gennemført, og »Seneste datodækning« viser den periode, der blev importeret.

## Kontrol af følsomme oplysninger

`pnpm check:private` fejler, hvis repoet indeholder termer fra den lokale denylist eller noget, der ligner rigtige e-mailadresser, konto-id'er, projektnumre, Cloud Run-adresser eller domæner.

1. Opret `.denylist` i repoets rod med én term pr. linje (organisationens navn, domæne, personnavne, konto-id'er). `#` er kommentar. En term matcher som delstreng; start linjen med `=` for kun at matche hele ord. Filen står i `.gitignore` og må aldrig committes; kontrollen fejler, hvis den bliver lagt klar til commit.
2. Slå pre-commit-kontrollen til én gang pr. klon: `pnpm hooks:install`. Herefter tjekkes de filer, der lægges klar til commit.
3. I GitHub kører `.github/workflows/privacy.yml` ved hver push og pull request. Læg de samme termer i hemmeligheden `PRIVATE_DENYLIST` under repoets *Settings › Secrets and variables › Actions › New repository secret*. Uden den kører kun mønsterkontrollen.

Kontrollen skriver fil, linje og type, men aldrig selve denylist-termen. Er et fund opdigtet, så brug `akvarium.example` eller pladsholder-id'er som `1111111111`. Som sidste udvej kan en linje undtages med kommentaren `privacy-check: ignore-line`.

Upload via GitHubs webside springer pre-commit over. Her er GitHub-workflowet den eneste kontrol, og det fanger først fejlen efter commit'et. Ved upload af hele filer: kør `pnpm check:private` lokalt før upload.
