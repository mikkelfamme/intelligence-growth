# Forsøgsanalyse og Meridian

Analyseprocessen læser et hashbundet input fra workerens midlertidige mappe og skriver validerbar JSON. Modelfit gemmer et låst datasæt, en NetCDF-posterior, resultat og manifest i artefaktområdet. Genåbning kontrollerer checksums og bygger Meridian-instansen fra versionslåste data og posterior. Scenarier bruger modellens faktiske posterior i samme miljø.

## Kørsel

```bash
uv sync --project analytics --locked
pnpm run test:analytics
pnpm run test:models:smoke
```

Workerens CLI startes med en eksplicit argumentliste fra `analytics/`.

```bash
uv run --locked python -m growth_analytics.cli model-audit \
  --input /sti/til/request.json \
  --output /sti/til/result.json \
  --artifacts /sti/til/artifacts
```

Exitkode 0 betyder, at JSON-resultatet kunne skrives. Vurder den faglige `status` eller `conclusion` i resultatet. Exitkode 2 skriver en fejl med kode og dansk meddelelse. Exitkode 3 skriver en generel procesfejl. Input er begrænset til 50 MiB. `APP_MODE=production` afviser syntetiske modeldata. Workerens artefaktmappe er en serverkonfiguration.

## Forsøg

`experiment-design` tager `method`, `alpha`, `power` og `treatmentShare`. En binær beregning tager kontrolraten `baseline` og den mindste relevante absolutte ændring `mde`. Eksklusion bruger en præregistreret `margin`. Kontinuerte udfald bruger `sd` fra en pilot. Et klyngeforsøg kan planlægges fra data pr. klynge eller fra individuel spredning med `planningUnit: "individual_with_icc"`, `clusterSize` og `icc`. Returneret stikprøve afrundes op pr. arm og gælder de angivne antagelser.

`experiment-analyse` anvender metoden for det præregistrerede design.

| `method` | Input | Analyse og begrænsning |
| --- | --- | --- |
| `binary` | `treatment` og `control` med `n` og `x` eller individuelle `rows` | Behandling minus kontrol, Newcombe/Wilson og ekstra konverterende skaleret til behandlingsgruppen |
| `revenue` | En række pr. randomiseret enhed med `unit`, `group` og numerisk `outcome` | Stratificeret, seedet percentil-bootstrap på forskellen pr. enhed. Inkluder observerede nuller |
| `exclusion` | Binært input og præregistreret absolut `margin` | Ensidet nedre Newcombe-grænse ved `1 - alpha`, guardrails og økonomi |
| `cluster` | `rows` med hver randomiseret klynge som én enhed | Tosidet randomiseringstest. Eksakt ved højst 20.000 allokeringer. Det rapporterede bootstrapinterval er eksplorativt |
| `matched_geo` | Balancerede `rows` med `geo`, `week`, `outcome`, en `targetGeo` og `postStart` | Ikke-negative donorer med vægtsum én. Måler præperiodens fejl, geografiske placeboer og følsomhed ved at udelade hver donor |
| `landing_ab` | Binært eller kontinuerligt input med `outcomeType` | Effekt mellem sidevarianter i populationen |
| `before_after` | `before` og `after` med sammenlignelige observerede udfald | Beskrivende ændring mellem periodemidler |
| `platform_lift` | `study` med leverandør, estimator, definition, enhed, vindue, kilde, estimat og interval | Gemmer leverandørens analyse med dens egne definitioner |

Individ- og klyngeanalyse bruger den oprindelige randomisering. Feltet `maturesAt` kontrolleres mod `asOf`. Enhedsinput afviser dubletter, kendt datatab, uens observationslængder og udfald med ukendt værdi. `treatmentShare` udløser en binomial kontrol af gruppestørrelser, `eligibleUnitTotal` afstemmer den kvalificerede population, og `maxContamination` anvender forsøgets kontamineringsgrænse. Analyser på gruppetotaler kræver en kilde med dokumenteret population og dækning. Interval, checksum, kodeversion, seed og eventuelle ændringer efter præregistrering står i resultatet. [Statsmodels Newcombe](https://www.statsmodels.org/stable/generated/statsmodels.stats.proportion.confint_proportions_2indep.html)

Økonomi kan angives med `spend`, `revenue`, `contribution` og `currency` pr. arm. Valutaforskelle afvises. Usikkerhed om udfaldet kan blokere beregning af iROAS og iCPA. En eksklusionsbeslutning viser non-inferiority sammen med besparelse, påvirkning af dækningsbidrag og guardrailstatus.

## Ugentligt datagrundlag

`model-audit` og `model-fit` tager præcis ét af `dataset`, `dailyDataset` eller en systemdefineret `fixture`.

- `dataset` bruger et balanceret ugepanel med `rows`, `channels`, `controls`, `controlRationales`, `kpi`, `kpiType`, `kpiVerified`, `currency`, `scope`, `snapshotId`, `sourceRefs` og eventuelle `annotations`.
- Hver ugerække har en ISO-mandag i `week`, `geo`, `kpi`, `spend` og `media` pr. kanal. Medtag relevante `controls`, `population`, `coverage` og versioner for geografier og målinger. Samlet nettoomsætning er et `revenue`-KPI. Ordrer og scans er `count`. Et tælle-KPI kan have dokumenteret `revenuePerKpi` med dækning i hele perioden.
- `dailyDataset` bruger `date` pr. række og `controlAggregation` pr. kontrolvariabel med `sum`, `mean` eller `max`. Forretningsmål og annonceforbrug summeres fra decimalværdier, før Meridian modtager flydende tal. En uge kræver alle syv observerede datoer og komplet dækning. Gentagne dage, blandet valuta og måledefinitioner, der skifter midt i ugen, stoppes før aggregering. Output gemmer checksummen for både dagsdata og det dannede ugepanel.
- Den syntetiske fixture `national` indeholder 156 uger og fire kanaler. `geo` indeholder 104 uger i tre syntetiske områder. `short` indeholder otte uger til kontrol af utilstrækkelig historik. Generatorens faste seed er 2701. Medieforbrug varierer uafhængigt pr. kanal. Eksponeringer beregnes fra variable priser, og nettoomsætning dannes af sæson, temperatur, ferie, adstock, Hill-respons og støj.

Audit kontrollerer dækning, grain, valuta, evaluerbare ugeforløb, lav variation, korrelation og ændringer i måledefinition. Sammenfaldende kanaler med næsten identiske signaler afvises. Policy kræver som standard mindst 156 sammenhængende uger nationalt og 104 geografisk. Kravene kan ændres i `policy`. Brug en faglig forklaring i `controlRationales` for hver kontrol, så f.eks. en kampagnedrevet mellemvariabel ikke glider ind som baggrundskontrol. Uafklarede målebrud afviser fit. Annoteringer kan holde berørte uger ude af træningsdelen uden at fjerne kendt mediehistorik. [Meridian om datamængde](https://developers.google.com/meridian/docs/pre-modeling/amount-data-needed)

## Træning og diagnostik

`specification` sætter seed, antal knuder, maksimalt lag, holdout-uger, rækkefølge for adstock og Hill, geometrisk eller binomialt decay, Hill-hældning og midpoint, Beta-prior for adstock samt en lognormal effektprior for monetære udfald. `profile: "standard"` bruger fire kæder og kan køres med en alternativ effektprior. `profile: "smoke"` bruger to korte kæder og er afgrænset til syntetiske data. Arbejdets præcise parametre står i `analytics/growth_analytics/model.py`.

Modelresultatet indeholder R-hat, effektiv stikprøve, eventuelle divergente overgange, observeret og forventet udfald, residualernes tidsmønster, adskilt holdout, native prædiktive mål, posteriorintervaller og kanalspecifikke priorintervaller. Standardprofilens følsomhedsrefit bruger samme datasæt med en forskudt effektprior. `experimentEvidence` sammenligner intervaller for en angivet kanal, når definitioner og scope er dokumenteret sammenlignelige. En model med hård diagnostisk fejl får `diagnostics_failed`, et åbent reviewflag giver `review_required`, og beståede kontroller giver `validated`. Ingen R²-grænse afgør alene status. [Meridian om diagnostik](https://developers.google.com/meridian/docs/user-guide/model-diagnostics)

Fit kan bindes til en idempotent `artifactId` i UUID-format. Samme id og samme input genåbner den tidligere kørsel. Ved andet input afvises genbrug. `model-inspect` tager `modelArtifact` og genåbner resultatet med checksumkontrol. Gendan alle filer i deres UUID-mappe til det isolerede artefaktområde.

## Scenarier

Send `type`, `budget`, valuta, `horizonWeeks`, valgfrie `weekWeights` og `channels` med `id` og `baseline`. Tilføj kanalspecifik `min`, `max`, `binding`, `locked`, `maxChange` (beløb) eller `maxChangePct` (andel). `scenario-simulate` tager en eksplicit `spend` for hver kanal eller fordeler restbudgettet inden for grænserne. Scenariet kontrollerer total, bindinger og kanalernes ændringer i hele afregningsenheder og returnerer `infeasible` ved konflikt.

- `budget` beregner fordeling og ugeplan.
- `assumptions` bruger `unitPrice` og `returnPerUnit`. En valgfri `halfSaturationUnits` gør responsen aftagende. `objective: "contribution"` kræver `margin` pr. kanal og trækker medieomkostninger fra.
- `model` bruger `modelArtifact` og kan afstemme `modelInputChecksum` og `baselineSnapshot`. `startWeek` og `geos` afgrænser perioden og geografierne. Standardprisen kommer fra det valgte scopes historik. `unitPrice` og `baselineUnitPrice` kan overskrive den. Fremtidens udfald modelleres med samme mediehistorik før perioden og med den angivne ugefordeling. Differencer bruger parrede posteriortræk. Ekstrapolation markeres for hver kanal og allokering. Budgetanbefaling kræver modelstatus `validated`, og syntetiske scenarier med åbne diagnostiske spørgsmål kræver eksplicit `allowDiagnostic: true` til demoinspektion.

`scenario-optimise` søger efter den bedste tilladte fordeling over stykvis lineære responskurver med heltalsbegrænsninger for segmentvalg. Efter optimering afstemmes beløbene i hele afregningsenheder, og den valgte fordeling genberegnes i den fulde responsmodel. Modelscenarier estimerer ekstra udfald fra de angivne medier og priser. [Meridian om scenarier](https://developers.google.com/meridian/docs/post-modeling/scenario-planning-and-future-budget-optimization)

## Fastlåste versioner

Meridian 1.4.0 er den nyeste undersøgte, stabile Meridian-version med udelukkende stabile obligatoriske afhængigheder. Den nyere stabile Meridian 2.2.1 har en eksplicit obligatorisk nightly-afhængighed til TensorFlow Probability. Brug Python 3.12, TensorFlow 2.20.0, TensorFlow Probability 0.25.0, NumPy 2.3.5, pandas 2.3.3, SciPy 1.18.1, statsmodels 0.14.6 og de låste afhængigheder i `analytics/uv.lock`. [Meridian 1.4.0 på PyPI](https://pypi.org/project/google-meridian/1.4.0/) · [Meridian 2.2.1 på PyPI](https://pypi.org/project/google-meridian/2.2.1/) · [Meridian 1.4.0-kilde](https://github.com/google/meridian/tree/v1.4.0)
