# Projektinstruktioner til Claude Code

## Repoet er offentligt

- Commit aldrig rigtige data, nøgler, tokens, konto-id'er, projekt-id'er, domæner eller organisationsnavne.
- Alt organisationsspecifikt læses fra `src/config/workspace.ts` (miljøvariabler `WORKSPACE_*`) eller fra Secret Manager.
- Demodata, tests og eksempler bruger den fiktive virksomhed »Akvariet« og domænet `akvarium.example`.
- Scan diff'en for id'er og hemmeligheder før hver leverance.

## Målarkitektur

- Browser-UI + backend på Google Cloud Run. Intet installeres på brugerens pc.
- Historik til og med i går læses fra et BigQuery-marketingmart med færdige views og QA-views for datafriskhed.
- Dagens tal hentes live fra GA4 Data API (inkl. realtime), Google Ads API og Meta Marketing API med få minutters cache.
- Nøgler i Secret Manager. Login via IAP, begrænset til ét Google Workspace-domæne.
- Hastighed er afgørende: læs fra små forudberegnede tabeller, ikke tunge views ved hver sidevisning. Mål og rapportér svartider.
- Den nuværende lokale Windows-opstart (`scripts/desktop-*`, `scripts/start-windows.cmd`, lokal PostgreSQL) udfases i ombygningen.

## Arbejdsform

- Arbejd i etaper. Start hver større opgave med en plan, og vent på ok før større ombygninger.
- Spørg før du fjerner eksisterende funktionalitet.
- Kør `pnpm typecheck` og `pnpm test:unit` før hver leverance, og rapportér de faktiske resultater.
- Skeln mellem implementeret, testet, liveverificeret og afventende adgang. Kald aldrig testdata for livedata.
- Foretag ingen eksterne handlinger (annoncekonti, mails, kundelister) uden konkret autorisation.
