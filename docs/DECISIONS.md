# Tekniske beslutninger

- Next.js App Router, React og TypeScript udgør én modulopdelt serverapplikation. API, worker og Python deler validerede domænekontrakter. PostgreSQL er autoritativ for brugerens arbejde og data.
- Medie-, forretnings-, søge-, ordre-, refund- og hændelsesfakta bruger typede tabeller. Redigerbare objekter bruger et fælles versioneret register med servervalidering og revisionsspor. Modeller bruger versionslåst JSON og NetCDF med SHA-256.
- En konfigureret OIDC-udsteder og det låste issuer/subject-par afgrænser ejeren. Demoidentitet kræver loopback og en separat databaseidentitet.
- Mediebeløb behandles som eksakt decimal i PostgreSQL og Decimal.js. Statistiske input konverteres ved analysegrænsen. Grants og kontantforbrug har særskilt finansiering. Observations- og estimattyper har egne definitioner.
- Datokontekst og deadlines håndteres som kalenderdage i Europe/Copenhagen. Budgetfordeling følger dagvægte og komplette dage. Demoens tid kan fastholdes, så eksemplerne kan reproduceres.
- Appstyret journey-timing genkontrollerer canonical hændelser og formål. Klaviyo er leveringsmotor. Godkendt binding, versionshash og journal styrer overrækkelsen. Klaviyo-styret ventetid afventer observeret understøttelse af omplanlægning og annullering.
- Den korte Meridian-profil kan trænes i en reproducerbar demo. Diagnostisk godkendelse kræver de valgte kontroller og låst historik. En demo kan inspicere en udtrykkeligt diagnostisk optimering.
- Den personlige UI bruger lokalt leveret Inter, lyse neutrale flader og indigo. Sidepanel, faner og tabelkontroller tilpasses desktop, tablet og mobil.
- Rapportformater genbruger ét gemt indholdssnapshot. Et låst rapportudtræk beholder det oprindelige scope og værdierne fra gemmetidspunktet.
