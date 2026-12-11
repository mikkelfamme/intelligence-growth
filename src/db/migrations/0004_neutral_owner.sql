-- 2.0.9: neutral standardværdi for ejerens visningsnavn og neutrale interne id'er.
--
-- 1. Nye rækker i growth_owner får visningsnavnet 'Ejer'. Eksisterende rækker beholder deres navn;
--    navnet vises ikke i appen (visningsnavne kommer fra WORKSPACE_OWNER_NAME og WORKSPACE_USERS).
alter table growth_owner alter column display_name set default 'Ejer';

-- 2. Lokal app, demo og test brugte et person-id som '<tilstand>-<navn>'. Det hedder nu '<tilstand>-owner'.
--    Google Ads-ændringer er knyttet til den bruger, der forberedte dem (data.ownerId), og kan kun godkendes
--    af samme bruger. Ventende og afsluttede ændringer flyttes til det nye id, så de stadig kan ses og godkendes.
--    IAP-brugere (iap-<sub>) og OIDC-ejere (uuid) berøres ikke. Revisionsspor (actor, approval.actorId,
--    updatedBy) ændres ikke: de beskriver, hvem der handlede dengang.
with candidates as (
  select id, version, data, archived_at, split_part(data->>'ownerId', '-', 1) || '-owner' as owner_id
  from growth_record
  where kind = 'external_change'
    and data->>'ownerId' ~ '^(development|test|demo)-[a-z]+$'
    and data->>'ownerId' !~ '-owner$'
  for update
), changed as (
  update growth_record as record
  set data = jsonb_set(record.data, '{ownerId}', to_jsonb(candidates.owner_id)), version = record.version + 1, updated_at = now()
  from candidates
  where record.id = candidates.id and record.version = candidates.version
  returning record.id, record.version, record.data, record.archived_at
)
insert into growth_record_version (record_id, version, data, archived_at, action, actor)
select id, version, data, archived_at, 'edited', 'migration:neutral-owner' from changed;
