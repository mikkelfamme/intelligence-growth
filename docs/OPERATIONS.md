# Privat drift

## Opstart fra en tom installation

Brug en ny projektmappe og en tom PostgreSQL-database. Installér med **pnpm install --frozen-lockfile** og **uv sync --project analytics --locked --python 3.12**. **pnpm run setup** automatiserer installation, migration og seed i den lokale demo. **pnpm run doctor** kontrollerer de lokale værktøjer.

Produktion kører som en Next.js Node-server og en separat TypeScript-worker med det låste Pythonmiljø. Brug separate databaser og credentials for produktion og demo. Produktionsopsætningen kræver en HTTPS-adresse, OIDC-konfiguration og dedikeret adgang til projektets egen database. [Aktiveringsliste](ACTIVATION_CHECKLIST.md)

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

Kør **pnpm run test:restore** til en ny database. Kontrollen sammenligner checksum for tabeller og artefakter, genåbner en Meridian-posterior og genberegner et gemt scenarie. En særskilt øvelse i det valgte hostingmiljø skal dokumentere opnået RPO og RTO. [Testrapport](TEST_REPORT.md)

På et netværk med administreret TLS-proxy kan Dockerbygningen bruge miljøets godkendte CA som en midlertidig BuildKit-secret. Ingen ekstra CA kopieres til slutbillederne, og certifikatkontrollen er aktiv gennem installationen.

~~~sh
docker build --secret id=build_ca,src=/sti/til/godkendt-ca-bundle.crt --target web .
docker build --secret id=build_ca,src=/sti/til/godkendt-ca-bundle.crt --target worker .
~~~
