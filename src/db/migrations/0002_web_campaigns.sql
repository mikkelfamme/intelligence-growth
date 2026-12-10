create table growth_web_campaign_daily (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  account text not null,
  source_id text not null,
  data_mode text not null,
  date date not null,
  timezone text not null,
  quality text not null,
  coverage text not null default 'complete',
  observed_at timestamptz not null default now(),
  run_id uuid references growth_sync_run(id) on delete restrict,
  snapshot_id uuid references growth_dataset_snapshot(id) on delete restrict,
  utm_source text not null,
  utm_medium text not null,
  utm_campaign text not null,
  product text,
  market text,
  region text,
  currency text not null,
  sessions bigint check (sessions >= 0),
  checkout_sessions bigint check (checkout_sessions >= 0 and checkout_sessions <= sessions),
  purchase_sessions bigint check (purchase_sessions >= 0 and purchase_sessions <= sessions),
  purchases bigint check (purchases >= 0),
  web_revenue numeric(24,8),
  constraint growth_web_campaign_grain_key unique (snapshot_id, source, account, source_id, date)
);

create index growth_web_campaign_date_idx on growth_web_campaign_daily(date, source, account);

create trigger growth_web_campaign_mode before insert or update on growth_web_campaign_daily
for each row execute function growth_enforce_data_mode();
