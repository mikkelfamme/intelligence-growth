# Målinger og beregninger

API'en transporterer valuta som decimalstreng. Databasen bruger `numeric(24,8)` på faktarækker. Domænelaget regner med decimaler og bevarer præcisionen gennem beregningen. Visningslaget afrunder til den valgte enhed. Datoer i filtre er inklusive start og slut. Standardperioden slutter ved seneste afsluttede kalenderdag i Europe/Copenhagen. Kildens dagsgrænse og tidszone bevares i datakontrakten.

| Måling | Definition | Datagrundlag |
| --- | --- | --- |
| Annonceforbrug | Summen af pengemedier i valgte kilder, valuta, konto, kanal og periode | Brug kontototalen, når den dækker det valgte udsnit. Ved kampagnefordeling afstem delsummer mod kontototal. DKK-forbrug og Grants-kredit holdes adskilt. |
| CPM | 1.000 × forbrug / registrerede eksponeringer | Sammenlign eksponeringsmetode, periode og population. Estimeret læsertal og leverede visninger har egne definitioner. |
| CPC | Forbrug / summerede klik | Klikdefinitionerne skal være sammenlignelige. |
| CTR | Summerede klik / summerede eksponeringer | Visning i procent ganger med 100. Tæller og nævner er typede og følger samme scope. |
| Platform-CPA | Forbrug / valgt platformskonvertering | Samme platform, handling, konverteringsvindue og datoakse. |
| Platform-ROAS | Platformstilskrevet værdi / forbrug | Værdidefinition og valuta følger platformen. |
| Nettoomsætning | Oprindelig omsætning minus dokumenterede refunderinger | Bevar både ordre og refundering. Tax basis, valuta og kildedato hører til resultatet. |
| Ordrer | Kvalificerede ordre-id'er fra ordresystemet | Én køber kan have flere ordrer. En ordre kan omfatte flere besøgende. |
| Verificerede besøg | Dokumenterede besøgsdage eller scans efter kildens definition | Scans, genindgang og unikke besøgsdage beskrives pr. kilde. |
| Observeret webadfærd | Validerede GA4-metrics for events, sessioner eller transaktioner | Definition, dækning og eventuel måleændring vises. |
| Omsætning pr. marketingkrone | Valgt forretningsomsætning / specificerede marketingomkostninger | Forholdet beskriver den valgte periode og de dækkede omkostninger. |
| Første kendte køb | Første dokumenterede kvalificerede ordre pr. pseudonymiseret køber | Brug mærkningen »første i observeret historik«, hvis historikken er ufuldstændig. |
| Genkøb | Senere kvalificeret ordre på samme pseudonyme køber-id | Opfølgning på køberens adfærd. |
| Genbesøg | Senere verificeret besøgsdato | Kræver scannings- eller tilsvarende dokumenteret besøgsdata. |
| Observeret kundeværdi | Nettoomsætning eller dokumenteret dækningsbidrag pr. køber over 30, 90, 180 eller 365 kalenderdage | Sammenlign samme horisont. Vis fuldt modnede kunder, censurerede kunder og valutadækning. |
| Inkrementelt udfald | Estimeret forskel mod et forsøgskontrolhold eller kontrafaktisk modeludfald | Vis estimator, enhed, interval og forudsætninger. |
| Unikt reach | Kildens deduplikerede reach i et specificeret scope | Daglige reach-tal eller kilder kan overlappe og kræver et deduplikeret grundlag. |

## Dækning og sammenligning

Værdien 0 betyder observeret nul. Ukendt dækning, umappet dimension og division med nul giver `null` og en årsagskode. En kendt delsum kan vises med status `partial`. Den kan bruges til at undersøge datagrundlaget. En officiel total kræver alle valgte kilder. Stale resultat kan inspiceres med status og observationstid. En fremskrivning kræver komplette, anvendelige dage.

Sammenligninger bruger seneste lige lange periode, tilsvarende datoer sidste år eller en manuel start- og slutdato. Den absolutte ændring er ny værdi minus baseline. Den relative ændring bruger baselinens størrelse som nævner og er ukendt ved baseline nul. Kilder med forskellige definitioner, ændrede datoakser eller mangler vurderes i forbindelse med datadækningen.

## Budget og økonomi

Plan til dato er budget × forløbet vægt / samlet vægt. Fremskrevet slutforbrug er forbrug × samlet vægt / forløbet vægt. Fremskrivningen beskriver det observerede tempo. Antallet af aktive, komplette dage vises. Standardgrænsen er syv. Restbudget er budget minus dækket forbrug. Disponibelt restbudget fratrækker bindinger, som endnu ikke er medregnet.

Dagens vejledende restbeløb er maksimum af nul og disponibelt restbudget ganget med dagens andel af den resterende vægt. Ved nul restvægt er dagsbeløbet ukendt. Ved nulbudget til dato er tempoet ukendt. Kanaler, konti og produkter kræver afstemte scopefelter. Produktionen og bureauomkostninger kræver deres egne verificerede omkostningsrækker.

Forbrugsvurderingen gemmes på budgetversionen. Identificeret forbrug, muligt påvirkeligt forbrug, hypotetisk besparelse, observeret udgiftsændring, estimeret ændring i salg og estimeret ændring i dækningsbidrag har hver deres beløb. Budgetrapporten viser kilden, antagelserne og versionens periode. Angiv ændringer som måleperioden minus referenceperioden. Dækningsbidrag efter marketing beregnes som ændringen i dækningsbidrag før marketing fratrukket den observerede udgiftsændring. Hypotetiske beløb kræver antagelser, og en observeret udgiftsændring kræver en kilde.

## Målgrupper og kanalroller

En købshypotese bruger den relevante ordrelinje. Fuld refundering af den linje fjerner kvalifikationen. En delvis ordrefundering uden linjemapping giver ukendt for den berørte betingelse. Starten på et 60-dages vindue er lokal midnat 59 kalenderdage før evalueringsdatoen. Slutningen er selve evalueringstidspunktet, eksklusivt. Segmentstørrelse, samtykkekvalificerede medlemmer, platformsmatch og faktisk rækkevidde vises særskilt.

Registrér én primær funnelrolle, eller fordel omkostningen med ikke-negative vægte med sum 100 %. Sekundære roller uden vægt er tags. Overlap af målgrupper kræver en fælles autoriseret identifikator eller en gyldig, afstemt overlaprapport. Union er A + B − skæringsmængden.

## Formler

Formelversion 1 kan læse godkendte målefelter. Tilgængelige funktioner er `sum`, `gennemsnit`, `min`, `max`, `coalesce` og `safe_divide`. Operatorer er `+`, `-`, `*` og `/` med parenteser. Forhold mellem rækker beregnes efter aggregering af tæller og nævner. Addition og subtraktion kræver samme enhed. Et eksplicit nul kan bruges som fallback i en typet beregning. Ukendte rækker i en aggregering giver en ukendt værdi.

## Handlinger og opfølgninger

Hver regel registrerer det berørte objekt, relevante filtre, regleversion, periode og det konkrete observationsgrundlag. Prioriteten viser hver af frist, dokumenteret betydning, datastyrke og indsats. En beregnet samlet prioritet bruger vægtene fra indstillinger. Ukendt betydning registreres som uafklaret. En manuel prioritet gemmes med begrundelse.

En beslutning gemmer det valgte alternativ, begrundelsen og den oprindelige periode. Opfølgningsdatoer regnes som lokale kalenderdage fra beslutningen. Standarderne er 14 og 30 dage. Ny observation kan føjes til en opfølgning og sammenholdes med det oprindelige udsnit. Konklusion om ekstra effekt kræver et forsøgs- eller modelresultat med dokumenteret kontrafaktisk grundlag.
