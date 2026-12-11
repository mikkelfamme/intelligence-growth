# Intelligence & Growth

Et personligt arbejdsrum til marketingdata, beslutninger og opfølgning: overblik, kampagner og funnel, økonomi, målgrupper, SEO-kalender, søgeord, købsrejser, rapporter og en AI-assistent.

Repoet er generisk. Det indeholder kun opdigtede demodata for en fiktiv virksomhed (»Akvariet«, `akvarium.example`). Rigtige konto-id'er, projekter, domæner og nøgler hører hjemme i en lokal `.env` eller i Cloud Run og må aldrig committes.

## Status

Version 2.0 er bygget som Next.js + PostgreSQL med en lokal Windows-opstart. Ombygningen sker i etaper (se [release-noter](docs/RELEASE_NOTES.md)) mod:

- browser-UI + backend på Google Cloud Run, uden installation på brugerens pc
- historik fra et BigQuery-marketingmart og dagens tal live fra GA4, Google Ads og Meta
- nøgler i Secret Manager og login via IAP

Fra version 2.0.3 findes koden til Cloud Run, live-tal, BigQuery-historik og IAP-login. Den er testet med opdigtede svar, men ikke sat i drift. Se [arkitektur](docs/ARCHITECTURE.md) og [planen for skiftet fra Windows-opstarten](docs/MIGRATION.md). Den lokale Windows-opstart virker fortsat og fjernes først, når Cloud Run kører.

Se `CLAUDE.md` for den aftalte målarkitektur.

## Konfiguration

Alle organisationsspecifikke værdier læses i `src/config/workspace.ts` fra miljøvariabler med præfikset `WORKSPACE_`. Uden variabler bruger appen demoværdierne. Den fulde liste står i `.env.example`.

## Udvikling

Forudsætninger: Node.js 24, pnpm 11.25, Docker med Compose v2, uv og OpenSSL.

~~~sh
pnpm install
pnpm run setup
pnpm run demo:up
~~~

Åbn http://127.0.0.1:3000/overview. Demobasen starter med mærkede syntetiske data.

## Kontrol

~~~sh
pnpm typecheck
pnpm test:unit
pnpm run verify   # fuld kontrol med PostgreSQL, Chromium, build og restore
~~~

Mere: [Release-noter](docs/RELEASE_NOTES.md) · [Arkitektur](docs/ARCHITECTURE.md) · [Skift til Cloud Run](docs/MIGRATION.md) · [Drift](docs/OPERATIONS.md) · [Database](docs/OPERATIONS-DB.md) · [Måledefinitioner](docs/METRIC_DICTIONARY.md) · [Søgeord](docs/KEYWORDS.md) · [SEO-kalender](docs/SEO_KALENDER.md) · [Klaviyo](docs/KLAVIYO.md) · [Modeller](docs/MODEL_PIPELINE.md)
