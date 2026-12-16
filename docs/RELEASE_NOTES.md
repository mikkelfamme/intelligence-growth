# Release-noter

## 2.0.12 · Rettelser efter første drift i Cloud Run

### Rettet
- **`pnpm queue:status` fejlede, før workeren havde kørt.** Forespørgslen på `pgboss.job` kørte i samme read only-transaktion som resten. Fandtes skemaet `pgboss` ikke endnu, blev transaktionen ugyldig ("current transaction is aborted"). Nu tjekkes tabellen med `to_regclass` først, og rapporten skriver "Ikke oprettet endnu". Læsningen er flyttet til `readQueueSnapshot` i `src/server/queue-report.ts`.
- **Google Ads-konverteringer pegede på en opdigtet tabel.** Kortlægningen `google_b2c_action` brugte `p_ads_AccountConversionStats_8888888888`. Tabelnavnet bygges nu af `WORKSPACE_GOOGLE_ADS_TRANSFER_CUSTOMER_ID` (overførslens kunde-id, typisk MCC'en) eller den primære konto fra `WORKSPACE_GOOGLE_ADS_ACCOUNTS`. Uden gyldigt id springes tabellen over.
- **Datakvaliteten viste kilden som forældet under historikhentningen.** En synkronisering af en ældre periode overskrev `coveredTo` og `coveredFrom`. Når historikken blev hentet baglæns, flyttede "til og med" sig derfor tilbage i tiden (fx "373 dage gammel", mens forsiden havde tal fra i går). Nu er `coveredTo` den seneste og `coveredFrom` den tidligste dato, der er hentet (`mergeCoverage`). En allerede forkert dato rettes ved næste daglige hentning. Kildens detaljer viser historikken separat som "Historik hentet tilbage til".
- **Driftsstatus viste "Worker: offline" med Cloud Run Job.** Med `APP_RUNNER=cloud-run-job` vises jobbets seneste kørsel (tid og exitkode) og næste planlagte kørsel. Uden læseadgang til jobbet vises "Kører som Cloud Run Job" og næste kørsel. Se docs/OPERATIONS.md › IAM-roller.

### Nye miljøvariabler
- `WORKSPACE_GOOGLE_ADS_TRANSFER_CUSTOMER_ID`: kunde-id i tabelnavnene fra Google Ads-overførslen. Tom = den primære konto.
- `WORKER_DAILY_TIME`: tidspunktet for den daglige kørsel (standard `09:00`). Bruges kun til visning.

### Ingen migration.

### Afprøvet
- Unit-tests: køstatus uden og med pg-boss-skemaet og ved fejl (efterligner PostgreSQL's afbrudte transaktion), tabelnavnet for Google Ads-konverteringer, `mergeCoverage` (ældre historikbid, rettelse af forkert dato, manglende dækning), næste daglige kørsel og jobstatus med fiktive svar fra Run Admin API (fejlet, lykkedes uden exitkode, 403, netværksfejl).
- Ikke afprøvet mod rigtig Cloud Run eller BigQuery.

## 2.0.11 · Workeren kører én gang dagligt som Cloud Run Job

### Nyt
- **Once-tilstand i workeren.** `node --import tsx src/server/worker.ts --once` (eller `WORKER_MODE=once`, `pnpm worker:once`) gør følgende: genopretter forladte job, planlægger forfaldne job én gang, behandler begge køer til de er tomme og stopper. Exitkode 0 betyder, at alt er behandlet. Exitkode 1 betyder, at et job fejlede endeligt eller workeren fejlede. Exitkode 2 betyder, at `WORKER_MAX_SECONDS` (standard 3300) blev nået med job tilbage. Den altid kørende tilstand er uændret.
- **Første fulde synkronisering i bidder.** Hver kilde husker den sammenhængende periode, den har hentet uden fejl (`syncedFrom`, `syncedTo`, `refreshedOn` på forbindelsen). En kørsel henter først de nyeste dage og derefter historikken bagud, 31 dage pr. job, til 400 dage er hentet (`WORKER_SYNC_CHUNK_DAYS`, `WORKER_INITIAL_SYNC_DAYS`). Bidderne holder kilderne under deres loft for API-kald. Når historikken er hentet, henter kørslen kun tilbageblikket én gang om dagen.
- **Højst én kørsel ad gangen.** Workeren holder en advisory lock i PostgreSQL. En kørsel, der starter, mens en anden kører, stopper straks med exit 0.
- **Knapper starter Cloud Run-jobbet.** Med `APP_RUNNER=cloud-run-job`, `WORKER_JOB` og `WORKER_JOB_REGION` starter webtjenesten jobbet via Run Admin API (`jobs.run`) med ADC, når en knap har sat et job i kø. Kører workeren allerede, startes intet. Mangler tilladelsen, viser appen en besked, og jobbet venter til den daglige kørsel.
- **`pnpm queue:status`.** Viser antal, typer, tilstande og datoer for ventende job, aldrig indholdet. Den læser kun. Ventende job kan annulleres med `--cancel-waiting --confirm=<antal>`. Der slettes intet.

### Ændret i once-tilstand
- Klaviyo-events hentes én gang pr. kørsel i stedet for hvert kvarter. Nye events kan være op til et døgn gamle.
- Forfaldne gæsterejsetrin (kun med `LIVE_EXTERNAL_ACTIONS=true`) leveres én gang pr. kørsel i stedet for hvert minut. De kan derfor komme op til et døgn senere end planlagt.
- Backup og vedligeholdelse køres ved hver kørsel i stedet for kl. 02.15. `syncMinute`, `backupMinute` og `eventIntervalMinutes` bruges ikke. Tidspunktet styres af Cloud Scheduler.
- Kilder, der er synkroniseret før 2.0.11, har ingen `syncedFrom`. Første kørsel henter derfor vinduet én gang igen. Dataene erstattes med samme indhold.

### Afprøvet
- Unit-tests: planlægningen (første fulde synkronisering af 400 dage i 13 bidder uden overlap, ingen ny hentning ved gentagne kørsler samme dag, tilbageblik næste dag, hul, søndag, events), sammenhængende periode, exitkoder, start af Cloud Run-jobbet med fiktive svar (startet, kører, ved at starte, 403, 404, manglende opsætning, netværksfejl) og køstatus.
- Integrationstest mod PostgreSQL: `--once` behandler køen og stopper med 0, en tom kø giver 0, en optaget lås giver 0 uden at røre køen, og et fejlet job giver 1. Den eksisterende test af den altid kørende worker består uændret.
- Ikke afprøvet i Google Cloud: oprettelse af jobbet, Cloud Scheduler, IAM og et rigtigt kald til `jobs.run`.

### Dokumentation
- `docs/OPERATIONS.md` › Cloud Run Job: kommandoer til jobbet (target `worker`, samme hemmeligheder, Cloud SQL og tjenestekonto), Cloud Scheduler kl. 09.00 Europe/Copenhagen, IAM-roller og køen før første kørsel.
- `docs/MIGRATION.md` afsnit 3: mulighed B er valgt.
- `deploy/cloudrun/service.yaml` og `.env.example`: `APP_RUNNER`, `WORKER_JOB`, `WORKER_JOB_REGION` og worker-variablerne.

## 2.0.10 · BigQuery-fejl kan diagnosticeres

### Rettet
- **BigQuery-svar uden job-id eller kolonner.** BigQuery v2 må svare med et tomt `jobReference.jobId`, når der ikke oprettes et job, fx ved tørkørsler og kortkørende forespørgsler. Den låste kontrakt afviste det før med »Kildens svar matcher ikke den låste kontrakt for BigQuery.results«. Et tomt job-id godtages nu og betyder »intet job«. `schema.fields` må også mangle, så længe jobbet ikke er færdigt. Et færdigt svar uden kolonner afvises stadig, nu som `BigQuery.schema`.
- Reelle kontraktbrud afvises fortsat: rækker, der ikke er lister, tal i stedet for tekst, ukendte kolonnetyper og manglende kolonner.

### Nyt
- **Diagnose af kontraktbrud.** Hver afvisning i BigQuery-integrationen logger `source_contract_violation` med kontrakten, trinnet (`dry_run`, `query`, `poll`, `page`, `table_metadata`), op til 10 afvigelser (sti, fejlkode, forventet og faktisk type), svarets feltnavne og `jobReference`/`jobComplete`. Værdier og rækker logges aldrig. Den første afvigelse står også i fejlbeskeden i appen, fx »Afvigelse: rows.0.f: invalid_type (forventet array, fik object)«.
- `deploy/cloudrun/service.yaml` har nu BigQuery-variablerne for datakilden (`BIGQUERY_*`) og historikken (`WORKSPACE_BIGQUERY_*`).

### Datodækning
»Seneste datodækning« viser de datoer, appen har importeret ved gennemførte synkroniseringer. Det er ikke det, der findes i BigQuery. En mislykket kørsel ændrer ikke dækningen. Står der kun én dag, fx 10.09.2025–10.09.2025, er det en tidligere vellykket import af én dag. Alle kørsler siden er fejlet på kontrakten. Dækningen opdateres ved første gennemførte synkronisering efter opdateringen.

### Afprøvet
- Unit-tests med opdigtede svar, der har samme opbygning som BigQuery v2: tørkørsel uden job-id og med tomt job-id, svar med `queryId`, `totalSlotMs`, `cacheHit` og `location`, polling, et tomt `pageToken` samt afvisning med logning uden værdier.
- Kontrakten er afstemt mod BigQuerys discovery-dokument og mod svarformer fra rigtige skrivebeskyttede forespørgsler og tørkørsler.
- Ikke liveverificeret: den præcise afvigelse i det svar, der fejlede hos jer. Første synkronisering efter opdateringen viser den i fejlbeskeden og i loggen, hvis den stadig findes.

### Dokumentation
- `docs/OPERATIONS.md` › BigQuery i Cloud Run: variabler, IAM-roller til tjenestekontoen og hvor diagnoseloggen findes.

## 2.0.9 · Ingen organisationsdata i repoet

### Nyt
- **Google Ads-konti er konfigurerbare.** `WORKSPACE_GOOGLE_ADS_ACCOUNTS="id:navn:rolle,…"` erstatter de faste B2C-, B2B- og Grants-konti med et valgfrit antal konti. Rollen `primary` bærer konverteringshandlingerne, `grants` holdes adskilt fra kontant forbrug, kan ikke få kontante budgetændringer og indgår ikke i dagens live-tal. Brugerfladen henter listen fra `/api/v1/system`.
- **Visningsnavn pr. bruger.** Under IAP kommer navnet fra `WORKSPACE_USERS="e-mail:navn,…"`, ellers fra e-mailadressens lokale del. Uden IAP bruges `WORKSPACE_OWNER_NAME`.
- **Kontrol af følsomme oplysninger.** `pnpm check:private` fejler ved termer fra en lokal, ikke-committet `.denylist` og ved noget, der ligner rigtige e-mails, konto-id'er, projektnumre, Cloud Run-adresser og domæner. Kører som pre-commit (`pnpm hooks:install`) og i GitHub (`.github/workflows/privacy.yml` med hemmeligheden `PRIVATE_DENYLIST`).

### Ændret
- Det interne id for den lokale app, demo og test hedder nu `<tilstand>-owner`.
- Nye ejer-rækker får visningsnavnet `Ejer` (migration `0004_neutral_owner.sql`).
- `.env.example` indeholder kun tomme eller opdigtede værdier.

### Påvirker eksisterende data
- `growth_owner.display_name`: kun standardværdien ændres. Eksisterende rækker beholder deres navn. Navnet vises ikke i appen; det indgår kun i dataeksporten. Under IAP oprettes ingen ejer-rækker.
- Forberedte Google Ads-ændringer (`external_change`) med et gammelt person-id fra den lokale app, demo eller test flyttes til `<tilstand>-owner`. Det giver en ny version med aktøren `migration:neutral-owner`, så ændringerne stadig kan ses og godkendes. IAP-brugere (`iap-<sub>`) og OIDC-ejere berøres ikke.
- Revisionsspor (`actor` i versionshistorikken, `approval.actorId`, `updatedBy`) ændres ikke. Gamle rækker kan derfor stadig vise det tidligere id som den, der handlede.
- `0001_initial.sql` har fået en neutral standardværdi. Migreringen godtager stadig den tidligere kontrolsum (LF og CRLF), så eksisterende databaser opgraderes uden fejl.

### Bagudkompatibelt
- `WORKSPACE_GOOGLE_ADS_B2C_ID`, `…_B2B_ID` og `…_GRANTS_ID` virker stadig, når `WORKSPACE_GOOGLE_ADS_ACCOUNTS` ikke er sat. De giver kontiene B2C (primary), B2B og Grants med de samme nøgler som før, så tilpasninger under Indstillinger og kampagneskabeloner bevares.
- Dagens live-tal bruger stadig `GOOGLE_ADS_ACCOUNT_IDS`, hvis den er sat.

### Afprøvet
- Unit-tests for kontolisten (format, roller, fejl, bagudkompatibilitet, live-udvælgelse), visningsnavne og privatlivskontrollen.
- Integrationstest af migration 0004 mod PostgreSQL.
- Manuelt: en database migreret med 2.0.8 blev opgraderet med 2.0.9 i PostgreSQL 17. Den gamle kontrolsum blev godtaget, og en gammel Google Ads-ændring blev flyttet til `test-owner`.

### Dokumentation
- `docs/OPERATIONS.md`: hvordan værdierne sættes i Cloud Run (konsol, gcloud med kommaer, Secret Manager) og hvordan kontrollen bruges.
- `docs/ARCHITECTURE.md`, `deploy/cloudrun/service.yaml` og `.env.example` er opdateret.

## 2.0.8 · IAP-login for navngivne konti

### Nyt
- `IAP_ALLOWED_EMAILS` lukker navngivne Google-konti ind, også konti uden `hd`-claim som private Gmail-konti. Listen er kommasepareret og bliver trimmet, gjort til små bogstaver og valideret som e-mailadresser.
- En bruger godkendes, hvis e-mailen står præcis på listen, eller hvis `hd` og e-mailens domæne matcher `IAP_ALLOWED_DOMAIN`. Mindst én af de to skal være sat, ellers svarer appen `setup_required`.

### Uændret
- JWT'en verificeres stadig for signatur, udsteder, målgruppe og udløb. `x-goog-authenticated-user-email` bruges aldrig alene. Andre konti afvises med 403 `owner_forbidden`.

### Kendt begrænsning
- Forberedte Google Ads-ændringer og deres historik hører til den bruger, der oprettede dem (`iap-<sub>`). To konti ser ikke hinandens ventende Google Ads-ændringer. Alle andre data og indstillinger er fælles.

### Afprøvet
- Unit-tests for liste alene, domæne alene, begge, ukendt e-mail, store bogstaver og mellemrum, ugyldig liste og manglende `hd`.

### Dokumentation
- `docs/ARCHITECTURE.md`, `docs/MIGRATION.md` trin 4 og `deploy/cloudrun/service.yaml` beskriver `IAP_ALLOWED_EMAILS`.

## 2.0.7 · Flytning af lokale data til drift

### Nyt
- `scripts/restore.ts <fil> --convert-from=development` gendanner en backup fra det lokale Windows-arbejdsrum i en production-database. Databasens identitet og `data_mode` i alle tabeller rettes i én transaktion, og svaret viser antal flyttede rækker pr. tabel. Uden valget afvises flytningen med en forklaring.
- Kun `development` → `production` er tilladt. Demo- og testdata kan ikke blive til livedata.

### Rettet
- `pg_dump` og `pg_restore` brugte værtsnavnet fra `DATABASE_URL` og overså `?host=/cloudsql/...`. De bruger nu socketmappen, når den er angivet.

### Afprøvet
- Integrationstest med rigtige databaser: development → production lykkes kun med valget, og development → test afvises.
- Manuelt: en backup fra PostgreSQL 18 blev gendannet i PostgreSQL 17 med `pg_restore` 18 og flyttet til production.

## 2.0.6 · Klar til første deploy

### Rettet
- Med `AUTH_MODE=iap` meldte systemstatus, at login ikke var sat op. Status tæller nu IAP som opsat login.

### Afprøvet
- Web-imaget (`docker build --target web`) er bygget, migreret mod en tom PostgreSQL og startet med `PORT=8080` som på Cloud Run. `/api/health` svarede `ok`, og en forespørgsel uden IAP-login blev afvist med 401.

### Dokumentation
- `deploy/cloudrun/service.yaml` har `APP_BASE_URL` og noter om byggemål og Cloud SQL-adresse. `docs/MIGRATION.md` beskriver migration som Cloud Run-job.

## 2.0.5 · Etape 6: plan for udfasning af Windows-opstarten

### Nyt
- **docs/MIGRATION.md** beskriver skiftet fra Windows-opstart til Cloud Run i ni trin. Hvert trin har et kontrolpunkt: Cloud SQL, flytning af data, webtjeneste, IAP, forudberegnet historik, live-tal, worker, to ugers parallel drift og til sidst sletning.
- **Sletteliste** over scripts, tests og kode, der hører til Windows-opstarten og desktop-login.
- **Tre muligheder for baggrundsjob** (pg-boss-workeren) med en anbefaling.

### Ikke ændret
- Ingen filer eller funktioner er fjernet. Windows-opstarten virker som før og slettes først efter parallel drift og en udtrykkelig godkendelse.

## 2.0.4 · Etape 5: alarmer og dagsopsummering

### Nyt
- **Alarmer.** Under Indstillinger → Alarmer vælger du et nøgletal, hvad det skal sammenlignes med (normal for ugedagen, samme dag sidste uge, i dag mod i går til samme tid eller en fast værdi), en grænse og en alvorlighed. Udløste alarmer står øverst i dagsbriefen, og kritiske alarmer kommer først under »Det skal du gøre«. Under tabellen står det, hvor mange alarmer der er kontrolleret og udløst, og hvor mange der manglede data.
- **Standardalarmer.** Uden egne alarmer bruges tre: ordrer mere end 25 % under normalen, medieforbrug pr. ordre mere end 30 % over normalen og forbrug i dag mere end 40 % over i går til samme tid. De slås fra, når du laver din første egen alarm.
- **Dagsopsummering.** Knappen samler kort fortalt, alarmer, ændringer, opgaver og datagrundlag i ét panel. Teksten kan kopieres til en mail eller Teams-besked. Demodata er mærket i teksten.

### Ændret
- »Kopiér opsummering« ligger nu i dagsopsummeringen og kopierer hele opsummeringen.
- Overskriften nævner antallet af udløste alarmer.

### Bevidst udeladt
- Appen sender ikke mails eller beskeder. Det kræver en konkret beslutning om modtagere og afsender.
- En alarm uden data udløses ikke. Den tælles som »uden data«, så et manglende tal ikke ligner et fald.

## 2.0.3 · Etape 4: arkitektur til Cloud Run

### Nyt
- **Dagens tal live.** Forsiden kan hente dagens omsætning og ordrer fra GA4 og medieforbrug, klik og visninger fra Google Ads og Meta, pr. time. I dag sammenlignes med i går til samme klokkeslæt. Svarene caches i 3 minutter. Fejler én kilde, vises de andre, og forsiden skriver »delvis«. Slås til med `LIVE_SOURCES`. Google Ads-kontoen for Grants regnes ikke med.
- **Hurtig historik fra BigQuery.** Med `HISTORY_SOURCE=bigquery` læser forsiden en forudberegnet tabel med én række pr. dag i stedet for martets tunge views. Skabelonen til den planlagte forespørgsel ligger i `deploy/bigquery/agg_daily_kpi.sql`.
- **Login med IAP.** Med `AUTH_MODE=iap` logger brugerne ind med deres Google Workspace-konto. Appen kontrollerer IAP's signerede token og afviser konti uden for det tilladte domæne.
- **Cloud Run-skabelon** i `deploy/cloudrun/service.yaml` med nøgler fra Secret Manager og en fast instans uden kold start.
- **docs/ARCHITECTURE.md** beskriver opbygningen, hvad der er testet, og hvad der afventer adgang. Den indeholder også målte svartider.

### Status
- Implementeret og testet med opdigtede svar: live-kilder, BigQuery-historik og IAP.
- Ikke liveverificeret: hverken live-kilderne eller IAP er kørt mod de rigtige tjenester fra appen, og tabellen `agg_daily_kpi` er ikke oprettet.
- Uden de nye miljøvariabler virker appen som i 2.0.2.

## 2.0.2 · Etape 3: moduler

### Ændret
- **Kortere navigation.** Kampagner og Funnel ligger nu under ét menupunkt med faner, og det samme gælder Søgeord og SEO-kalender (»SEO og søgeord«). Alle sider og adresser virker som før, og brødkrummen viser, hvor du er.
- **Datakvalitet øverst på Data og forbindelser** med antal kilder pr. tilstand og hver kildes seneste dato.

### Nyt
- **Budgettempo på forsiden.** Budgettet med størst afvigelse vises med forbrug mod plan til dato og et skøn ved periodens slutning. Ligger forbruget mere end 10 % fra planen, kommer det med under »Det skal du gøre«.

### Rettet
- Topbjælken kunne gå ud over skærmkanten på tablets ved lange sidenavne.
- Demosøgeordet »aarskort familie« er omdøbt til »aarskort familie dyreliv«, så filtertesten igen afprøver delord. Testen fejlede allerede før version 2.0.


## 2.0.1 · Etape 2: forsiden »I dag«

### Nyt
- **Dagsbrief øverst på Mit overblik.** Én sætning siger, hvordan det gik i går sammenlignet med en normal dag af samme ugedag, og hvor mange ting der kræver opmærksomhed.
- **Tabel med i dag og i går.** For ordrer, omsætning, medieforbrug, medieforbrug pr. ordre, omsætning pr. annoncekrone (MER) og klik vises: i dag indtil nu (og i går til samme tid), i går, ændring mod normalniveauet (gennemsnit af op til fire foregående samme ugedage), ændring mod sidste uge og de seneste 14 dage.
- **Det har ændret sig.** En ændring markeres kun, hvis den er mindst 15 % fra normalniveauet og usædvanlig for ugedagen (mindst 1,5 standardafvigelser, eller mindst 25 %, når der er for få dage til en standardafvigelse). Små tal markeres ikke. Manglende tal på en dag, der normalt har tal, markeres også.
- **Det skal du gøre.** Højst fem punkter: kilder med problemer, ændringer i den forkerte retning og de vigtigste handlinger med frist.
- **Kopiér opsummering** lægger dagsbriefen på udklipsholderen til en mail eller Teams-besked. Intet sendes automatisk.
- **Svartider.** Alle API-svar har en `Server-Timing`-header. Langsomme kald (over 800 ms) logges. Dagsbriefens svartid vises på siden.

### Teknik
- Nyt endepunkt `GET /api/v1/today`. Historikken caches i 10 minutter og live-tal i 3 minutter.
- Live-laget (`src/data/live.ts`) har en fælles grænseflade for GA4, Google Ads og Meta. I demo bruges opdigtede, tydeligt mærkede tal. Uden live-forbindelse siger siden det i stedet for at vise nul.

### Kendte begrænsninger
- I produktion vises dagens tal først, når live-kilderne fra etape 4 er sat op.


## 2.0.0 · Etape 1: designsystem og datatillid

### Nyt
- **Datatillid altid synlig.** Øverst på alle sider står det, om tallene er demodata, livedata eller en blanding af live- og testdata. Demodata er skraveret, så det ikke kan forveksles med rigtige tal.
- **Datafriskhed pr. kilde.** Én knap opsummerer kildernes tilstand: opdateret, delvis dækning, forsinket, forældet eller fejl. Panelet viser hver kildes seneste dato i forhold til dens normale forsinkelse (annonceplatforme 1 dag, GA4 2 dage, Search Console 3 dage) og om kilden leverer live-, demo- eller testdata.
- **Kom godt i gang.** Uden forbundne kilder viser overblikket de fire første forbindelser, der skal sættes op.
- **Brugerens navn og initialer** kommer fra `WORKSPACE_OWNER_NAME` og ikke længere fra koden.

### Ændret
- Nyt farve- og typografisystem: farve bruges til data og tilstand, mens rammen holdes i blæk og neutrale flader. Ens tal-bredde (tabulære tal), roligere overskrifter og en ny mørk tilstand.
- Navigationen er grupperet efter arbejdsgang: Dagligt, Performance, Søgning, Indsigt og System. Ingen moduler er fjernet.
- Topbjælken bliver stående ved scroll.
- Indlæsning vises med en tydeligere aktivitet.

### Oprydning
- Døde links i driftsdokumentationen er fjernet.
- `tsconfig.tsbuildinfo` er fjernet fra repoet (den var allerede i `.gitignore`).

### Kendte begrænsninger
- Forsiden svarer endnu ikke på »i dag og i går«. Det kommer i etape 2.
- Live-tal for i dag virker stadig kun i den lokale udviklingsopsætning. Cloud Run-arkitekturen kommer i etape 4.
