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

Tabellen gælder den altid kørende worker (`pnpm worker`, lokalt). I once-tilstand (Cloud Run Job, se nedenfor) sker alt én gang pr. kørsel, normalt kl. 09.00:

| Aktivitet | Altid kørende worker | Once-tilstand |
| --- | --- | --- |
| Aggregerede kilder | Dagligt fra kl. 09.00 med tilbageblik | Pr. kørsel: manglende dage og historik i bidder, derefter tilbageblik én gang om dagen |
| Klaviyo-events | Hvert kvarter (`eventIntervalMinutes`) | Én gang pr. kørsel: i går og i dag. Nye events kan være op til et døgn gamle i appen |
| Forfaldne gæsterejsetrin (`LIVE_EXTERNAL_ACTIONS=true`) | Hvert minut | Én gang pr. kørsel. Et trin kan blive leveret op til et døgn senere end planlagt |
| Backup og udløbne importer | Dagligt fra kl. 02.15 | Én gang pr. kørsel |
| Job fra knapper i appen | Inden for få sekunder | Når webtjenesten har startet jobbet (`APP_RUNNER=cloud-run-job`), ellers ved næste daglige kørsel |

`syncMinute`, `backupMinute` og `eventIntervalMinutes` bruges ikke i once-tilstand. Tidspunktet styres af Cloud Scheduler.

## Cloud Run Job (daglig worker)

Workeren kan køre som Cloud Run Job i stedet for som en altid kørende instans (MIGRATION.md afsnit 3, mulighed B). Med `--once` (eller `WORKER_MODE=once`) gør den dette og stopper:

1. Genopretter job, der mistede en tidligere worker.
2. Planlægger forfaldne job: backup, vedligeholdelse og én synkronisering pr. aktiveret kilde.
3. Behandler begge køer, til intet kører og intet forfalder inden for to minutter. Når en kilde er færdig med en bid, planlægges den næste.
4. Afslutter med en exitkode.

| Exitkode | Betydning |
| --- | --- |
| 0 | Alt er behandlet. Også når en anden kørsel allerede var i gang (loggen siger `worker_once_busy`). |
| 1 | Mindst ét job fejlede endeligt, eller workeren kunne ikke starte. Se `job_problem` i loggen og køen i appen. |
| 2 | `WORKER_MAX_SECONDS` blev nået, før køen var tom. Resten fortsætter ved næste kørsel. |

Kun én kørsel arbejder ad gangen. Workeren holder en lås i PostgreSQL (advisory lock), mens den kører. Starter Cloud Scheduler og en knap i appen hver sin kørsel, stopper den ene straks med exit 0. Kør jobbet med `--tasks=1`.

| Variabel | Standard | Betydning |
| --- | --- | --- |
| `WORKER_MODE` | tom | `once` svarer til `--once`. |
| `WORKER_MAX_SECONDS` | `3300` | Maks. køretid i sekunder (60–86400). Sæt jobbets `--task-timeout` lidt højere. |
| `WORKER_INITIAL_SYNC_DAYS` | `400` | Hvor mange afsluttede dage den første fulde synkronisering henter pr. kilde (1–1825). |
| `WORKER_SYNC_CHUNK_DAYS` | `31` | Dage pr. synkroniseringsjob. Gør den mindre, hvis en kilde fejler med »Vælg en kortere periode« eller loft for API-kald. |

### Første fulde synkronisering

Hver kilde husker den sammenhængende periode, den har hentet uden fejl (`syncedFrom`–`syncedTo` på forbindelsen). Ud fra den henter en kørsel kun det, der mangler:

1. Mangler perioden helt, hentes de seneste 31 dage først. Derefter hentes historikken bagud, 31 dage ad gangen, til `WORKER_INITIAL_SYNC_DAYS` dage er hentet. Hver kilde har højst ét synkroniseringsjob ad gangen.
2. Er der et hul siden sidste kørsel, lukkes det fremad fra dagen efter `syncedTo`.
3. Ellers hentes kun tilbageblikket én gang om dagen (3 dage, om søndagen 14), så sene rettelser fra kilden kommer med.

Start den første fulde synkronisering manuelt efter deploy: `gcloud run jobs execute growth-worker --region <region> --wait`. Den kan kræve flere kørsler. Exit 2 betyder, at der er mere at hente. Kør kommandoen igen, eller lad den daglige kørsel fortsætte.

Gentagne kørsler henter ikke det samme igen. En periode får jobnøglen `once:<kilde>:<fra>:<til>`, og samme nøgle giver samme job. En gennemført periode køres ikke igen. En fejlet periode prøves igen ved næste kørsel. Dataene er også idempotente: en snapshot med samme indhold genbruges, og datoerne peges om på den.

Kilder, der er synkroniseret med en version før 2.0.11, har ingen `syncedFrom`. Første kørsel henter derfor vinduet én gang igen. En manuel hentning (»Hent valgt periode«) tæller kun med i perioden, når den rører eller overlapper den.

### Køen før første kørsel

Har databasen job fra den lokale app, så se dem før første kørsel. Udfasede jobtyper fejler og giver exit 1. Scriptet viser antal, typer, tilstande og datoer, aldrig jobbenes indhold:

~~~sh
pnpm queue:status
~~~

Annullering kræver to flag. Uden `--confirm` viser den kun, hvad der ville ske. Kørende job berøres ikke. Intet slettes: jobbene får tilstanden `cancelled` og kan genstartes i appen.

~~~sh
pnpm queue:status --cancel-waiting --kind=sync
pnpm queue:status --cancel-waiting --kind=sync --confirm=<antal fra forrige kommando>
~~~

Mod Cloud SQL køres scriptet fra worker-imaget gennem Cloud SQL Auth Proxy, på samme måde som migrationen i MIGRATION.md trin 1: `docker run --rm --network host -e APP_MODE=production -e DATABASE_URL=… --entrypoint node <worker-image> --import tsx scripts/queue-status.ts`.

### Opret jobbet

Byg og gem worker-imaget (Dockerfile-målet `worker`, det indeholder `pg_dump` til backup):

~~~sh
docker build --target worker -t <region>-docker.pkg.dev/<projekt>/growth/worker:2.0.11 .
docker push <region>-docker.pkg.dev/<projekt>/growth/worker:2.0.11
~~~

Jobbet skal have de samme hemmeligheder, den samme Cloud SQL-instans og den samme tjenestekonto som webtjenesten. Følgende laver en fil med tjenestens almindelige miljøvariabler og en liste over dens hemmeligheder. Login- og runner-variablerne udelades, fordi workeren ikke bruger dem. Filen indeholder ikke hemmelighedernes værdier, kun deres navne:

~~~sh
gcloud run services describe <tjeneste> --region <region> --format=json | python3 -c '
import json, sys
c = json.load(sys.stdin)["spec"]["template"]["spec"]["containers"][0]
skip = {"APP_RUNNER", "WORKER_JOB", "WORKER_JOB_REGION", "WORKER_JOB_PROJECT", "AUTH_MODE", "IAP_AUDIENCE", "IAP_ALLOWED_DOMAIN", "IAP_ALLOWED_EMAILS", "WORKSPACE_USERS"}
plain = {e["name"]: e.get("value", "") for e in c.get("env", []) if "valueFrom" not in e and e["name"] not in skip}
secrets = [e["name"] + "=" + e["valueFrom"]["secretKeyRef"]["name"] + ":" + e["valueFrom"]["secretKeyRef"].get("key", "latest") for e in c.get("env", []) if "valueFrom" in e]
open("worker-env.yaml", "w").write("".join(f"{k}: {json.dumps(v)}\n" for k, v in plain.items()))
open("worker-secrets.txt", "w").write(",".join(secrets))
print("Variabler:", sorted(plain)); print("Hemmeligheder:", [s.split("=")[0] for s in secrets])'
~~~

~~~sh
gcloud run jobs create growth-worker --region <region> \
  --image <region>-docker.pkg.dev/<projekt>/growth/worker:2.0.11 --args=--once \
  --service-account <growth-web-konto> --set-cloudsql-instances <projekt>:<region>:<instans> \
  --tasks 1 --max-retries 0 --task-timeout 3600 --cpu 1 --memory 1Gi \
  --env-vars-file worker-env.yaml --set-secrets "$(cat worker-secrets.txt)"
~~~

En ny version deployes med `gcloud run jobs update growth-worker --region <region> --image …`. Slet `worker-env.yaml` og `worker-secrets.txt` bagefter.

Backup i jobbet: Containerens disk forsvinder efter kørslen. Sæt derfor kun `BACKUP_DESTINATION` og `BACKUP_ENCRYPTION_KEY`, hvis destinationen er et monteret volumen (fx en Cloud Storage-bucket med `--add-volume`). Ellers står backuppen i Cloud SQL's egne automatiske sikkerhedskopier.

### Cloud Scheduler kl. 09.00

~~~sh
gcloud scheduler jobs create http growth-worker-daily --location <region> \
  --schedule "0 9 * * *" --time-zone "Europe/Copenhagen" \
  --uri "https://run.googleapis.com/v2/projects/<projekt>/locations/<region>/jobs/growth-worker:run" \
  --http-method POST \
  --oauth-service-account-email <scheduler-konto> \
  --oauth-token-scope "https://www.googleapis.com/auth/cloud-platform"
~~~

Tidszonen `Europe/Copenhagen` følger sommer- og vintertid. Afprøv med `gcloud scheduler jobs run growth-worker-daily --location <region>`.

### Knapper i appen starter jobbet

Med `APP_RUNNER=cloud-run-job`, `WORKER_JOB=growth-worker` og `WORKER_JOB_REGION=<region>` på webtjenesten virker knapperne sådan: »Hent valgt periode«, synkronisering, eksport og backup sætter først jobbet i kø. Derefter starter webtjenesten en kørsel af Cloud Run-jobbet via Run Admin API (`jobs.run`) med tjenestekontoens ADC. Projektet læses fra metadata-serveren. `WORKER_JOB_PROJECT` er kun nødvendig, hvis jobbet ligger i et andet projekt.

- Kører workeren allerede, startes ingen ny kørsel. Den kørende finder også det nye job.
- En netop startet kørsel, der endnu ikke har taget låsen, startes ikke igen inden for 90 sekunder.
- Mangler tilladelsen, får appen beskeden »Jobbet er sat i kø og venter til den daglige kørsel. Webtjenesten har ikke tilladelse til at starte Cloud Run-jobbet (run.jobs.run) …«. Jobbet bliver i køen og behandles kl. 09.00. Loggen har `"event":"job_runner_trigger","status":"permission_denied"`.
- Uden `APP_RUNNER` startes intet. Lokalt gør den altid kørende worker arbejdet.

Modelkørsler er udfaset (`model_fit` m.fl.) og har ingen knap i 2.0.11.

### IAM-roller

En administrator giver rollerne. Appen giver ikke selv roller.

| Konto | Rolle | Hvor | Hvorfor |
| --- | --- | --- | --- |
| Scheduler-kontoen (fx `growth-scheduler`, en særskilt tjenestekonto) | Cloud Run Invoker (`roles/run.invoker`) | Kun på jobbet `growth-worker` | Starte jobbet kl. 09.00 (`run.jobs.run`) |
| `growth-web` (webtjenesten) | Cloud Run Jobs Executor (`roles/run.jobsExecutor`) | Kun på jobbet `growth-worker` | Starte jobbet fra knapperne (`run.jobs.run`). Rollen er snævrere end Cloud Run Developer, som også kan ændre og slette job |
| `growth-web` som jobbets runtime-identitet | Cloud SQL Client, Secret Manager Secret Accessor på hemmelighederne, BigQuery Data Viewer og Job User | Som for webtjenesten | Har kontoen dem allerede til webtjenesten, skal intet tilføjes |
| Den person, der opretter jobbet og planen | Cloud Run Developer, Service Account User på `growth-web` og Cloud Scheduler Admin | Projektet / tjenestekontoen | Oprette og opdatere jobbet med `growth-web` som identitet og oprette planen |

~~~sh
gcloud run jobs add-iam-policy-binding growth-worker --region <region> --member serviceAccount:<scheduler-konto> --role roles/run.invoker
gcloud run jobs add-iam-policy-binding growth-worker --region <region> --member serviceAccount:<growth-web-konto> --role roles/run.jobsExecutor
~~~

Rollerne er givet på jobbet, ikke på projektet. Kontoerne kan derfor ikke starte andre job.

**Driftsstatus i appen.** Med `APP_RUNNER=cloud-run-job` viser Driftsstatus jobbets seneste kørsel (tid og exitkode) og næste planlagte kørsel i stedet for "Worker: offline". Webtjenesten læser jobbet med `run.jobs.get` og kørslens opgave med `run.tasks.list`. Viser appen kun "Kører som Cloud Run Job" uden seneste kørsel, mangler `growth-web` læseadgang til jobbet. Giv i så fald Cloud Run Viewer (`roles/run.viewer`) på jobbet:

~~~sh
gcloud run jobs add-iam-policy-binding growth-worker --region <region> --member serviceAccount:<growth-web-konto> --role roles/run.viewer
~~~

Næste kørsel beregnes ud fra `WORKER_DAILY_TIME` (standard `09:00`) i `WORKSPACE_TIMEZONE`. Ret den, hvis planen i Cloud Scheduler ændres.

*Kontrol:* Cloud Run › Jobs › `growth-worker` › *Kørsler* viser én kørsel kl. 09.00 med status *Gennemført*. Loggen har `worker_once_finished` med antal gennemførte og fejlede job. Start et job fra appen, fx en synkronisering eller en eksport. Der starter en ny kørsel inden for få sekunder, og jobbet får status *Gennemført*.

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

### Google Ads-konverteringer fra BigQuery

Den valgfri kortlægning `google_b2c_action` læser `google_ads.p_ads_AccountConversionStats_<id>` fra Google Ads-overførslen. Tabellens suffiks er overførslens kunde-id. Kører overførslen fra en managerkonto (MCC), er suffikset MCC'ens id, ikke den primære kontos. Sæt da `WORKSPACE_GOOGLE_ADS_TRANSFER_CUSTOMER_ID` til MCC'ens id. Rækkerne filtreres stadig på den primære konto (`customer_id`). Uden gyldigt id springes tabellen over.

*Kontrol:* `bq ls <projekt>:google_ads | grep AccountConversionStats` viser tabelnavnet. Suffikset skal svare til `WORKSPACE_GOOGLE_ADS_TRANSFER_CUSTOMER_ID` eller, hvis den er tom, til den primære konto.

## Kontrol af følsomme oplysninger

`pnpm check:private` fejler, hvis repoet indeholder termer fra den lokale denylist eller noget, der ligner rigtige e-mailadresser, konto-id'er, projektnumre, Cloud Run-adresser eller domæner.

1. Opret `.denylist` i repoets rod med én term pr. linje (organisationens navn, domæne, personnavne, konto-id'er). `#` er kommentar. En term matcher som delstreng; start linjen med `=` for kun at matche hele ord. Filen står i `.gitignore` og må aldrig committes; kontrollen fejler, hvis den bliver lagt klar til commit.
2. Slå pre-commit-kontrollen til én gang pr. klon: `pnpm hooks:install`. Herefter tjekkes de filer, der lægges klar til commit.
3. I GitHub kører `.github/workflows/privacy.yml` ved hver push og pull request. Læg de samme termer i hemmeligheden `PRIVATE_DENYLIST` under repoets *Settings › Secrets and variables › Actions › New repository secret*. Uden den kører kun mønsterkontrollen.

Kontrollen skriver fil, linje og type, men aldrig selve denylist-termen. Er et fund opdigtet, så brug `akvarium.example` eller pladsholder-id'er som `1111111111`. Som sidste udvej kan en linje undtages med kommentaren `privacy-check: ignore-line`.

Upload via GitHubs webside springer pre-commit over. Her er GitHub-workflowet den eneste kontrol, og det fanger først fejlen efter commit'et. Ved upload af hele filer: kør `pnpm check:private` lokalt før upload.
