# Låste afhængigheder

Manifest og lockfiler bruger eksakte versioner. Pakkerne er opløst via det officielle npm-register og PyPI. TypeScript 6 og TanStack Table 8 er valgt for kompatibilitet med henholdsvis lintværktøjet og tabellernes stabile React-API. Meridian 1.4.0 er den seneste verificerede udgave i pakken, hvor hele den valgte Pythonstak kan installeres med stabile udgivelser.

Node.js 24.22.3 · pnpm@11.25.0 · Python 3.12 · uv 0.13.9 · PostgreSQL 18.3.

| Node-pakke | Version |
| --- | --- |
| @anthropic-ai/sdk | 1.14.0 |
| @axe-core/playwright | 4.14.1 |
| @fontsource-variable/inter | 5.3.0 |
| @js-temporal/polyfill | 0.5.1 |
| @playwright/test | 1.65.1 |
| @radix-ui/react-dialog | 1.3.1 |
| @tailwindcss/postcss | 4.3.5 |
| @tanstack/react-table | 8.21.3 |
| @types/node | 24.19.2 |
| @types/pg | 8.23.1 |
| @types/react | 19.3.1 |
| @types/react-dom | 19.3.0 |
| ajv | 8.20.0 |
| axe-core | 4.14.1 |
| cheerio | 1.2.0 |
| csv-parse | 7.0.3 |
| decimal.js | 10.6.0 |
| drizzle-orm | 0.45.4 |
| eslint | 9.39.5 |
| eslint-config-next | 16.4.6 |
| exceljs | 4.4.0 |
| google-auth-library | 11.3.4 |
| ipaddr.js | 2.5.0 |
| lucide-react | 1.79.0 |
| next | 16.4.6 |
| openai | 7.64.0 |
| openid-client | 6.9.1 |
| pdf-lib | 1.17.1 |
| pg | 8.23.1 |
| pg-boss | 12.39.0 |
| postcss | 8.5.33 |
| react | 19.3.1 |
| react-dom | 19.3.1 |
| react-hook-form | 7.92.0 |
| recharts | 3.11.1 |
| tailwindcss | 4.3.5 |
| tsx | 4.23.15 |
| typescript | 6.0.3 |
| typescript-eslint | 8.74.0 |
| vitest | 5.1.1 |
| zod | 4.6.7 |

Komplette transitive afhængigheder findes i [pnpm-lock.yaml](../pnpm-lock.yaml) og [analytics/uv.lock](../analytics/uv.lock). Python- og leverandørrevisioner fremgår af [modelvejledningen](MODEL_PIPELINE.md), [Klaviyo-kontrakten](KLAVIYO.md) og [kildemappingen](DATA_MAPPING.md).
