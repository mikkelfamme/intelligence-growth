-- Refresh the exact copy written by the former budget-overrun rule.
-- Keep owner edits, the captured figures and the previous version.
with candidates as (
  select id, version, data, data->>'objectTitle' as budget_name
  from growth_record
  where kind = 'action' and archived_at is null
    and data->>'origin' = 'rule' and data->>'rule' = 'budget_overrun'
    and (
      data->>'description' = (data->>'objectTitle') || ' overskrider begge tærskler for det nuværende forbrugstempo.'
      or data->>'issue' = (data->>'objectTitle') || ' overskrider begge tærskler for det nuværende forbrugstempo.'
      or data->>'recommendation' = 'Gennemgå bindinger, kanalfordeling og et alternativt scenarie.'
    )
  for update
), rewrites as (
  select id, version, data || jsonb_strip_nulls(jsonb_build_object(
    'description', case when data->>'description' = budget_name || ' overskrider begge tærskler for det nuværende forbrugstempo.'
      then 'Skønnet for ' || budget_name || ' ligger over den planlagte ramme. Åbn budgetplanen for at se de registrerede udgifter og de datoer, skønnet bygger på.' end,
    'issue', case when data->>'issue' = budget_name || ' overskrider begge tærskler for det nuværende forbrugstempo.'
      then 'Skønnet for ' || budget_name || ' ligger over den planlagte ramme. Åbn budgetplanen for at se de registrerede udgifter og de datoer, skønnet bygger på.' end,
    'recommendation', case when data->>'recommendation' = 'Gennemgå bindinger, kanalfordeling og et alternativt scenarie.'
      then 'Tjek det aktuelle dagsbudget i annoncekontoen og overvej, om den planlagte ramme skal justeres.' end
  )) as data
  from candidates
), changed as (
  update growth_record as record
  set data = rewrites.data, version = record.version + 1, updated_at = now()
  from rewrites
  where record.id = rewrites.id and record.version = rewrites.version
  returning record.id, record.version, record.data, record.archived_at
)
insert into growth_record_version (record_id, version, data, archived_at, action, actor)
select id, version, data, archived_at, 'edited', 'migration:budget-copy' from changed;
