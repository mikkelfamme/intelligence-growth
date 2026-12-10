create table growth_database_identity (
  singleton boolean primary key default true check (singleton),
  mode text not null check (mode in ('development', 'test', 'demo', 'production'))
);

create table growth_owner (
  id uuid primary key default gen_random_uuid(),
  singleton boolean not null default true unique check (singleton),
  issuer text not null,
  subject text not null,
  display_name text not null default 'Mikkel',
  timezone text not null default 'Europe/Copenhagen',
  locale text not null default 'da-DK',
  created_at timestamptz not null default now(),
  unique (issuer, subject)
);

create table growth_session (
  token_hash text primary key,
  owner_id uuid not null references growth_owner(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index growth_session_expires_idx on growth_session(expires_at);

create table growth_record (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind ~ '^[a-z][a-z0-9_-]{0,59}$'),
  version integer not null default 1 check (version > 0),
  data jsonb not null check (jsonb_typeof(data) = 'object'),
  data_mode text not null check (data_mode in ('development', 'test', 'demo', 'production')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz
);
create index growth_record_kind_mode_idx on growth_record(kind, data_mode, archived_at, updated_at);

create table growth_record_version (
  record_id uuid not null references growth_record(id) on delete restrict,
  version integer not null check (version > 0),
  data jsonb not null check (jsonb_typeof(data) = 'object'),
  archived_at timestamptz,
  action text not null check (action in ('created','edited','archived','restored')),
  actor text not null,
  created_at timestamptz not null default now(),
  primary key (record_id, version)
);

create table growth_idempotency (
  key text primary key,
  fingerprint text not null,
  response jsonb not null,
  created_at timestamptz not null default now()
);

create table growth_dataset_snapshot (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  account text not null,
  data_mode text not null,
  fields jsonb not null check (jsonb_typeof(fields) = 'object'),
  row_count integer not null check (row_count >= 0),
  start_date date,
  end_date date,
  checksum text not null,
  coverage text not null check (coverage in ('complete','partial','missing','stale','unknown')),
  observed_at timestamptz not null default now(),
  check (start_date <= end_date),
  unique (source, account, checksum)
);
create index growth_snapshot_scope_idx on growth_dataset_snapshot(source, account, observed_at);

create table growth_dataset_partition (
  source text not null,
  account text not null,
  kind text not null,
  date date not null,
  snapshot_id uuid not null references growth_dataset_snapshot(id) on delete restrict,
  coverage text not null check (coverage in ('complete','partial','missing','stale','unknown')),
  observed_at timestamptz not null,
  primary key (source, account, kind, date)
);
create index growth_dataset_partition_date_idx on growth_dataset_partition(date, kind);

create table growth_sync_run (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  account text not null,
  snapshot_id uuid references growth_dataset_snapshot(id) on delete restrict,
  status text not null,
  start_date date,
  end_date date,
  cursor text,
  watermark text,
  row_count integer not null default 0,
  error_code text,
  observed_at timestamptz not null default now()
);

create table growth_media_fact_daily (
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
  grain text not null,
  campaign_id text,
  campaign text,
  campaign_type text,
  device text,
  network text,
  product text,
  market text,
  channel text not null,
  funnel text,
  cost_type text not null default 'cash',
  spend numeric(24,8),
  currency text not null,
  tax_basis text not null default 'unknown',
  impressions bigint check (impressions >= 0),
  clicks bigint check (clicks >= 0),
  click_kind text,
  conversion_action text,
  unique (snapshot_id, source, account, source_id, date)
);
create index growth_media_fact_daily_date_idx on growth_media_fact_daily(date, channel);

create table growth_business_fact_daily (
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
  grain text not null,
  product text,
  market text,
  result_type text not null,
  currency text not null,
  tax_basis text not null default 'unknown',
  revenue numeric(24,8),
  margin numeric(24,8),
  orders bigint check (orders >= 0),
  visits bigint check (visits >= 0),
  sessions bigint check (sessions >= 0),
  users bigint check (users >= 0),
  observed_transactions bigint check (observed_transactions >= 0),
  observed_revenue numeric(24,8),
  unique (snapshot_id, source, account, source_id, date, result_type)
);
create index growth_business_fact_daily_date_idx on growth_business_fact_daily(date);

create table growth_search_fact_daily (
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
  property text not null,
  search_type text not null default 'web',
  grain text not null,
  page text,
  query text,
  clicks bigint check (clicks >= 0),
  impressions bigint check (impressions >= 0),
  position numeric(24,8),
  unique (snapshot_id, source, account, source_id, date)
);
create index growth_search_fact_daily_date_idx on growth_search_fact_daily(date);

create table growth_attributed_result_daily (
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
  campaign_id text,
  metric text not null,
  grain text not null,
  count numeric(24,8),
  attribution_window text not null,
  date_basis text not null,
  value numeric(24,8),
  currency text,
  conversion_action text,
  unique (snapshot_id, source, account, source_id, date, metric, attribution_window, date_basis)
);
create index growth_attributed_daily_date_idx on growth_attributed_result_daily(date);

create table growth_order (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  source_order_id text not null,
  buyer_id text not null,
  key_version text not null,
  order_at timestamptz not null,
  currency text not null,
  amount numeric(24,8) not null check (amount >= 0),
  state text not null,
  market text,
  geography text,
  contribution numeric(24,8),
  complete_history boolean not null default false,
  unique (source, source_order_id)
);
create index growth_order_buyer_idx on growth_order(buyer_id, order_at);

create table growth_order_line (
  order_id uuid not null references growth_order(id) on delete restrict,
  source_line_id text not null,
  product text,
  quantity integer not null check (quantity > 0),
  price numeric(24,8) not null check (price >= 0),
  tax_basis text not null,
  booked_for date,
  ticket_ref text,
  primary key (order_id, source_line_id)
);

create table growth_refund (
  order_id uuid not null references growth_order(id) on delete restrict,
  source_refund_id text not null,
  source_line_id text,
  amount numeric(24,8) not null check (amount >= 0),
  occurred_at timestamptz not null,
  state text not null,
  quantity integer check (quantity >= 0),
  primary key (order_id, source_refund_id),
  foreign key (order_id, source_line_id) references growth_order_line(order_id, source_line_id) on delete restrict
);

create table growth_visit (
  source text not null,
  source_scan_id text not null,
  ticket_ref text not null,
  occurred_at timestamptz not null,
  definition text not null,
  primary key (source, source_scan_id)
);

create table growth_membership (
  source text not null,
  source_id text not null,
  buyer_id text not null,
  product text not null,
  valid_from date not null,
  valid_to date not null,
  status text not null,
  primary key (source, source_id),
  check (valid_from <= valid_to)
);
create index growth_membership_buyer_idx on growth_membership(buyer_id);

create table growth_consent_fact (
  source text not null,
  source_id text not null,
  profile text not null,
  channel text not null,
  purpose text not null,
  status text not null,
  effective_at timestamptz not null,
  observed_at timestamptz not null default now(),
  primary key (source, source_id)
);
create index growth_consent_profile_idx on growth_consent_fact(profile, effective_at);

create table growth_guest_event (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  source_event_id text not null,
  schema_version text not null default '1.0',
  event_id text not null,
  type text not null,
  subject_key text not null,
  order_key text,
  ticket_key text,
  occurred_at timestamptz not null,
  received_at timestamptz not null default now(),
  properties jsonb not null check (jsonb_typeof(properties) = 'object'),
  unique (source, source_event_id)
);
create index growth_guest_event_subject_idx on growth_guest_event(subject_key, occurred_at);

create table growth_job (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  key text not null unique,
  state text not null,
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  result jsonb,
  error_code text,
  error_message text,
  attempts integer not null default 0,
  queue_id uuid,
  lease_until timestamptz,
  heartbeat_at timestamptz,
  due_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index growth_job_state_due_idx on growth_job(state, due_at);

create table growth_limit_lease (
  bucket text not null,
  period text not null,
  used numeric(24,8) not null default 0 check (used >= 0),
  primary key (bucket, period)
);

create function growth_enforce_data_mode() returns trigger language plpgsql as $$
begin
  if new.data_mode is distinct from (select mode from public.growth_database_identity where singleton) then
    raise exception 'data mode does not match the database identity' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger growth_record_mode before insert or update on growth_record for each row execute function growth_enforce_data_mode();
create trigger growth_snapshot_mode before insert or update on growth_dataset_snapshot for each row execute function growth_enforce_data_mode();
create trigger growth_media_mode before insert or update on growth_media_fact_daily for each row execute function growth_enforce_data_mode();
create trigger growth_business_mode before insert or update on growth_business_fact_daily for each row execute function growth_enforce_data_mode();
create trigger growth_search_mode before insert or update on growth_search_fact_daily for each row execute function growth_enforce_data_mode();
create trigger growth_attribution_mode before insert or update on growth_attributed_result_daily for each row execute function growth_enforce_data_mode();
