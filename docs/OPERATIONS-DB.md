# Database, login og gendannelse

## Database og isolation

Kør `pnpm run db:migrate` med miljøets `APP_MODE` og `DATABASE_URL`. Første migration kræver en tom database til projektet. Den opretter en permanent identitet for dataområdet, som kontrolleres ved opstart og før appens første adgang. Rækker i snapshot-, medie- og registreringstabellerne kontrolleres også i databasen. Produktion, demo og test får hver deres database og bør have hver sin databasebruger i privat drift.

Migrationsprogrammet tager en PostgreSQL-lås, udfører SQL og registrerer filens SHA-256 i én transaktion. Bevar anvendte migrationsfiler. Opret en ny SQL-migration til fremtidige skemaændringer.
Synkroniserede faktarækker gemmes i typede tabeller med eksakte decimaltal, kildetidszone, observeret tidspunkt, snapshot og kørsel. Overlappende kørsler publicerer de berørte dage atomisk. Hvert tidligere snapshot kan åbnes ved dets id. En forkert række, duplikeret granularitet eller fejlet pagination registreres særskilt, så den seneste gyldige læsevisning bevares.

Redigerbare registreringer har versionsnummer, arkivering og et auditspor. Genforsøgsnøglen er knyttet til det kanoniske input inden for samme dataområde. Samme nøgle med ændret input udløser en konflikt. Importforhåndsvisninger med rækkedata og deres kvitteringer udløber efter 24 timer. En allerede bekræftet import kan fortsat læse sin kvittering.

## Personlig adgang

Privat drift kræver HTTPS for appen og en HTTPS OIDC-udsteder. Registrér `${APP_BASE_URL}/auth/callback` i identitetsudbyderen. Angiv udstederen præcist som i ID-tokenets `iss`, samt klient-id, klientens serversecret og `APP_ENCRYPTION_KEY` som en særskilt base64-kodet nøgle på 32 bytes. Konfigurér token-endpointets klientautentifikation. Standard er `client_secret_post`. Sæt `AUTH_CLIENT_AUTH_METHOD=client_secret_basic` når udbyderen kræver HTTP Basic.

Angiv `OWNER_SUBJECT` med den stabile OIDC-identitet. `OWNER_EMAIL` kan bruges ved første binding, når udbyderen leverer `email_verified=true`. Appen gemmer bindingen til issuer og subject. Login bruger Authorization Code, S256 PKCE, state, nonce og checks af tokenets signatur. En session er en tilfældig opaque cookie. Kun dens SHA-256 gemmes i databasen. Logout er `POST /auth/logout` fra appens origin. Sessioner udløber efter otte timer, og de udelades fra backup og JSON-eksport.

Demonstration og test kræver en loopback-adresse for `APP_BASE_URL` og appens HTTP-binding. Demoiden virker alene med en database mærket `demo`. Testiden virker alene med `test`. Brug `pnpm run demo:up` til lokal opstart.

## Opbevaring og eksport

Nettoordreanalyse og målgrupper bruger en versioneret HMAC-SHA-256 med adskilte referencer pr. kilde og nøgleformål. En køber knyttes til en verificeret adgangsscanning gennem et eksakt ticket-id i samme kildes granularitet og tidsperiode. Samtykke registreres efter formål og kanal. Rå kontaktdata opbevares i de godkendte kildesystemer.

Den logiske JSON-eksport omfatter versioner, relationer, faktrækker, indstillinger, snapshots, modelreferencer og separate kontrolsummer. Midlertidige importforhåndsvisninger, credentials og aktive sessioner er udeladt. Håndtér JSON-filen som privat driftsdata.

Godkend og dokumentér opbevaring og sletning for gæstedata pr. kilde og kategori før liveimport. Billetkøberens HMAC er en pseudonym reference. Backupretention styres særskilt fra driftsdatabasen.

## Backup

`BACKUP_DESTINATION` er en mappe på den dokumenterede destinations disk eller mount. Brug et uafhængigt backupmedie til privat drift. Aktivér en separat `BACKUP_ENCRYPTION_KEY` i driftens secretlager og test adgangen fra workerens identitet. `ANALYTICS_ARTIFACT_DIR` peger på arbejdsmappen med modelartefakter. Backup krypterer et PostgreSQL custom-format-dump og modeller med AES-256-GCM. Manifestet omfatter dataområde samt byteantal og SHA-256 for hver fil. Backup kan køre automatiseret fra worker eller manuelt med følgende kommando.

```sh
pnpm exec tsx scripts/backup.ts
```

Backupdestinationen bruger som standard 30 dages retention for appens egne backupfiler. `BACKUP_RETENTION_DAYS` kan ændres. Sørg for tilstrækkelig diskplads til midlertidigt spool og kryptering. `BACKUP_TEMP_DIR` kan angive spooldisken. Værktøjernes PostgreSQL-majorversion skal være kompatibel med serveren. På en udviklingsmaskine uden PostgreSQL-værktøjerne kan `PGTOOLS_CONTAINER` pege på projektets lokale databasecontainer.

## Gendannelse

1. Opret en tom PostgreSQL-database uden at migrere den og afsæt en ny artefaktmappe.
2. Angiv den nye database i `DATABASE_URL`, samme `APP_MODE` som backupfilen, den særskilte backupnøgle og den nye artefaktmappe. Start inspektionen med ekstern automation slået fra.
3. Gendan fra en valideret backupfil og afstem indstillinger, registreringer, beløb, snapshots og modelartefakter. Appens lokale sessioner oprettes ved næste login.

```sh
pnpm exec tsx scripts/restore.ts /sti/til/backup.agb
```

Restore autentificerer hele arkivet og kontrollerer checksums før databaseskrivning. PostgreSQL-gendannelsen udføres som én transaktion. Artefakter kopieres til staging på destinationsdisken og flyttes derefter. Hvis flytning af den klargjorte artefaktmappe fejler efter PostgreSQL-commit, behold databasen til inspektion og gentag gendannelsen mod en ny tom database og en ledig mappe. Integrationskøen genskabes af worker med appens bevarede jobtilstande. Afstem alle eksterne operationer med ukendt resultat før liveaktivering.

Kør `pnpm run test:restore` for at oprette to nye lokale testdatabaser, afprøve forkert ciphertext og afvise gendannelse til en eksisterende database. Testen afstemmer tabellernes checksums, et historisk layout, et eksakt mediebeløb og åbner et syntetisk modelresultat fra den gendannede artefaktmappe.

## Genforsøg for AI-forespørgsler

Klienten genbruger `Idempotency-Key` ved afbrudt forbindelse. API'et kræver nøglen før et konfigureret eksternt AI-kald. PostgreSQL registrerer en hash af nøglen, en hash af spørgsmålet og filtrene samt starttilstanden, før et kald kan reservere kvote eller bruge udbyderen. En igangværende forespørgsel kan hentes igen med samme nøgle. Et udbydertimeout eller en afbrudt proces giver resultat uafklaret og kræver afstemning af leverandørforbrug før en ny forespørgsel.

Med samtalelagring slået til peger kvitteringen på det afsluttede svar og dets evidens. Med samtalelagring slået fra gemmes alene den minimale kvittering, og browseren kan ikke genskabe et svar, den aldrig modtog. Kvitteringshashes bevares for at undgå dobbeltbetaling. Ved gendannelse af en backup fra før et AI-kald skal udbyderens historik afstemmes før genforsøg.
