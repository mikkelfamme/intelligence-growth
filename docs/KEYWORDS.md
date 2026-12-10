# Søgeord til akvarium.example og Google Ads

1. Gå til **Søgeord**. Skriv fx »akvarium billetter«, eller indsæt adressen på en side på akvarium.example. Du kan vælge en periode i toppen.
2. Se visninger, klik og placering fra Search Console. Rækker med visninger uden klik eller en placering fra 4 til 20 giver et konkret sted at begynde. Placering er vægtet efter visninger. Search Console leverer et udsnit af søgningerne.
3. Gem et søgeord eller en idé. Vælg, om du vil bruge det på akvarium.example, i Google Ads eller begge steder. Skriv et notat om næste skridt, og flyt ordet videre til **Klar til brug**, når du har besluttet, hvad du vil gøre.
4. Brug **Keyword Planner** til at undersøge andre ord og se Googles estimat for månedlige søgninger i det land og sprog, du har valgt. Lokale idéer starter med ukendt søgevolumen. Annoncekonkurrence beskriver, hvor mange annoncører der byder på ordet.

I **Kampagner** åbner **Undersøg søgeord** samme arbejdsrum med idéens emne og eventuelle landingsside udfyldt.

## Skjul ord i resultaterne

Skriv fx `akvarium, dyr` under **Skjul ord**, og vælg **Tilføj** eller tryk Enter. Hele ord og udtryk skjuler fx »akvarium billetter«. Vælg **Også dele af ord**, hvis filteret også skal skjule »aarskort«. Filteret gælder målinger, idéer og Keyword Planner. Du kan stadig finde alle dine gemte søgeord i listen nederst.

Du kan fjerne hvert ord med krydset eller gendanne alle resultater med **Ryd filter**. Filteret følger adressen, når du søger videre, vælger en anden periode eller genindlæser siden.

## Datakilder

- **Search Console** bruger den eksisterende forbindelse med læseadgang til en akvarium.example-ejendom. Aktivér forbindelsen under **Data og forbindelser**. Knappen **Hent målinger** læser forespørgsler for din periode og eventuelle side. Sidemålinger og ejendomsmålinger ligger i separate udsnit og summeres hver for sig. [Search Console Search Analytics](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)
- **Keyword Planner** bruger en aktiv Google Ads-forbindelse med adgang til den valgte annoncekonto. Opsæt kontoen og de eksisterende Google Ads-nøgler i den private produktion. Opslaget læser forslag via `generateKeywordIdeas` i den låste Google Ads v26 REST-version. Appen gemmer de poster, du vælger. [Google Ads v26 discovery](https://googleads.googleapis.com/$discovery/rest?version=v26)
- **Demo** viser syntetiske Search Console-målinger og særskilt markerede eksempeltal fra Keyword Planner. Datakildernes kontrakter kan prøves uden annoncekonti eller ledelsesadgang.
