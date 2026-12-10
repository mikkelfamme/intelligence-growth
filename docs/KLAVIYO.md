# Gæsterejser og Klaviyo

## Årskort som målgruppe til annoncering

Gem et segment i Klaviyo, hvis medlemsregel omfatter køb eller fornyelse af Årskort inden for de foregående 300 dage. Opret en målgruppe fra Klaviyo-skabelonen i appen, og indsæt segment-id’et. Du kan gemme et forslag som `membership300SegmentId` i Klaviyo-forbindelsens konfiguration. Evalueringen læser aktuelt medlemskab med `segments:read` og `profiles:read`. Den bruger kun profilreferencer og gemmer dem som HMAC-nøgler i den private opgørelse. Evalueringsdatoen følger opslaget.

Klaviyo-medlemskab og ret til annonceaktivering opgøres særskilt. Før en eventuel eksklusion kan du sammenligne forventet besparelse og ændring i købsraten i et forsøg. Eksportforhåndsvisningen viser kravene til en autoriseret identitetspipeline og den valgte kampagnetype. Demoen bruger en fast syntetisk liste. Produktionsopslag kræver læsenøgle, pseudonymiseringsnøgle og et tilgængeligt segment på den konkrete konto.

Journeydefinitionens noder, tekster og overgange gemmes som en versioneret graf. De seks startforløb ligger som inaktive kladder. Simulationen viser kvalifikation, fravalg, omplanlægning, afventende trin, afvisning og observerede udfald. Input med modstridende kildehændelser, ukendte placeholders eller omgåede samtykkekontroller afvises. Simulationstidspunktet er fast for hver kørsel.

## Kontrakt

Adapteren sender revisionsheaderen `2026-10-15`. Ved opslaget var dette den stabile officielle revision. De fire kontraktfixtures i `tests/unit/fixtures/klaviyo` stammer fra commit `5491e43876ba6f51b77d2c5fd68dd7e8824d0bed` i Klaviyos OpenAPI. Enhederne i vores kontrakttest er genererede request payloads, og svarene kommer fra en isoleret fixturetransport. [Klaviyo OpenAPI](https://github.com/klaviyo/openapi/tree/5491e43876ba6f51b77d2c5fd68dd7e8824d0bed)

| Funktion | Endpoint og revision | Adgang |
| --- | --- | --- |
| Metadata | `GET /api/flows/`, `/api/segments/`, `/api/metrics/` | `flows:read`, `segments:read`, `metrics:read` |
| Definition | `GET /api/flows/{id}/?additional-fields[flow]=definition` | `flows:read` |
| Events | `GET /api/events/` med metrikfilter og datointerval | `events:read` |
| Segmentmedlemmer | `GET /api/segments/{id}/profiles/` | `segments:read`, `profiles:read` |
| Profilkontrol | `GET /api/profiles/{id}/?additional-fields[profile]=subscriptions` | `profiles:read` |
| Rapportering | `POST /api/flow-values-reports/`, `/api/campaign-values-reports/` | `flows:read`, `campaigns:read` |
| Skabelon | `POST /api/templates/` og read-back af indhold | `templates:write`, `templates:read` |
| Kladde | `POST /api/flows/` med `definition` og `temporary_id` | `flows:write` |
| Aktivering og pause | `PATCH /api/flows/{id}/` til `live` eller `manual` og read-back | `flows:write` |
| Triggerhændelse | `POST /api/events/` med dedikeret metrik, profil-id og `unique_id` | `events:write` |

Rapporteringen bevarer Klaviyos udsendelsesdato og verificerede kontotidszone. Canonical events bruger hændelsens eget tidspunkt. Begrænsede eller afbrudte sidekæder publiceres ikke som dækkende synkronisering. Planlagt eventpolling bruger seneste gemte vandmærke med et justerbart overlap. Manuelle synkroniseringer dækker den valgte periode og kan hente Reporting API, når den verificerede konverteringsmetrik og kontotidszone er opsat. Kildestatus viser tilgængelighed pr. capability. Produktionsprober for skrivning kræver en konkret kontrolleret driftsændring. [Reporting API](https://developers.klaviyo.com/en/reference/reporting_api_overview), [Get Events](https://developers.klaviyo.com/en/reference/get_events)

## Timing og flowkladder

Workeren evaluerer den versionslåste graf med canonical events. Lokal dato beregnes i Europe/Copenhagen. Den genbruger opsætningens afventende trin ved ændringer og genkontrollerer ordre, dato, kortstatus og tilladelse umiddelbart før overdragelsen. Det dedikerede flow har én mailhandling, et tokenfilter på sin triggerhændelse og en formålsbestemt Klaviyo-kontrol. En graf med flere mailtrin kompileres pr. valgt meddelelsestrin via `nodeId`. Klaviyo-timing er blokeret, indtil kontoens omplanlægning og annullering har dokumenteret kontraktdækning. [Create Flow](https://developers.klaviyo.com/en/reference/create_flow), [Update Flow](https://developers.klaviyo.com/en/reference/update_flow)

Kompilering viser både flowdefinition og HTML-skabelon. Flowet bruger den bindende skabelonreference. Mailafsender, metrik-id og skabelon skal stemme ved read-back. Service kræver en særskilt verificeret serviceegenskab og godkendt transaktionel status pr. meddelelse. Indhold og providerstatus kontrolleres igen før aktivering. Klaviyos behandling efter overdragelse afstemmes som providerstatus. [Transaktionelle mails](https://help.klaviyo.com/hc/en-us/articles/360003165732)

Ejeren kan forhåndsvise den præcise diff via `prepare-approval`, bekræfte dens hash og derefter anvende det gemte godkendelses-id inden 15 minutter. Miljøets `LIVE_EXTERNAL_ACTIONS=true` og særskilte skrivenøgle er nødvendige for en virkelig ændring. En afbrudt ekstern operation gemmes som ukendt og læses tilbage fra Klaviyo før nye beslutninger. En aktiv eller uafklaret aktivering spærrer for en anden version af samme meddelelsestrin. Demo bruger en særskilt fixturejournal og skriver kun til falske flows.

## Opsætning, der afventer adgang

Brug `KLAVIYO_PRIVATE_API_KEY` til læsning og `KLAVIYO_WRITE_API_KEY` til konkret godkendt skrivning. Brug samme separate secretlager til `IDENTITY_HMAC_KEY` og dens versionsreference. Sikker runtimekonfiguration understøtter eventmapping pr. verificeret metrik-id og kildefeltnavn. Emner, beløb og rå kontaktværdier bruges ikke som identitetsnøgle. Providerprofilens interne id anvendes til kortlægning og overdragelse. Billetsystemets profilbinding kræver et tilladt, dokumenteret join.

Opsæt konverteringsmetrik og kontotidszone til rapporter. Konfigurer metriknavn og metrik-id for dedikerede journeyhændelser samt verificeret afsender og kompileret skabelon. Serviceforløbenes endelige providerklassifikation og suppression skal efterprøves på den konkrete konto. Den offentlige vej- og parkeringsside svarede HTTP 200 under byggeriet. Antal ledige pladser kræver særskilt datakilde og udløbstid. [Find vej og parkering](https://www.akvarium.example/find-vej-og-parkering)

Workeren finder nye, forfaldne og ændrede kundehenvendelser i hold af højst 100 profiler pr. aktivt meddelelsestrin. En profil med over 10.000 hændelser afventer en afgrænsning af kildedækningen. Billetsystemets runtimeforbindelse, de faktiske samtykkescopes og efterfølgende levering afventer kontoadgang og konkret efterprøvning.

## Lokal afprøvning

- `pnpm exec vitest run tests/unit/journeys.test.ts` tester seks journeys, sommertid, sen refundering, ukendt og tilbagekaldt samtykke, fleksibel billet, den låste OpenAPI, udbyderfejl og skriveblokering.
- `pnpm run test:integration` omfatter `tests/integration/journeys.test.ts`. Den testfil kørte mod en særskilt migreret PostgreSQL-database. Den kontrollerer kladdeafstemning efter timeout, samtidig oprettelse, versioneret aktivering/pause og idempotent synkronisering. Alle eksterne svar i disse tests kommer fra fixturetransporten.
- Jeg åbnede forløbet Praktisk information før besøget og kørte simulation og kompilering i Chromium ved 1.440 × 900, 1.024 × 768 og 390 × 844. Alle tre størrelser viste det kompilerede resultat uden vandret sidescroll.
