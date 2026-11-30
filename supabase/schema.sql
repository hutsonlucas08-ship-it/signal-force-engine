-- Signal Force engine: database schema (Supabase / Postgres)
-- Run once in the Supabase SQL editor.

create table if not exists wallets (
  address     text primary key,
  label       text,
  active      boolean not null default true,
  added_at    timestamptz not null default now()
);

create table if not exists signals (
  id              bigserial primary key,
  signature       text not null,
  wallet          text not null,
  mint            text not null,
  symbol          text,
  token_amount    numeric,
  sol_spent       numeric,
  block_time      timestamptz,
  received_at     timestamptz not null default now(),

  -- Auditor
  verdict         text not null default 'PENDING',  -- PASS | KILL | PENDING
  kill_reasons    text[] not null default '{}',
  checks          jsonb not null default '{}'::jsonb,

  -- Market snapshot at signal time
  entry_price     numeric,
  liquidity_usd   numeric,
  pair_created_at timestamptz,
  pair_address    text,
  dex             text,

  -- Outcomes (filled by price-check)
  price_5m        numeric,
  price_15m       numeric,
  price_1h        numeric,
  price_4h        numeric,
  liquidity_4h    numeric,
  max_price       numeric,
  min_price       numeric,
  rugged          boolean not null default false,
  last_checked_at timestamptz,

  unique (signature, wallet, mint)
);

create index if not exists signals_received_idx on signals (received_at desc);
create index if not exists signals_open_idx on signals (received_at) where price_4h is null;

-- Run log for scheduled jobs and errors (shown on the dashboard)
create table if not exists events (
  id          bigserial primary key,
  at          timestamptz not null default now(),
  kind        text not null,      -- webhook | price_check | error
  detail      jsonb not null default '{}'::jsonb
);
create index if not exists events_at_idx on events (at desc);

-- Lock everything down: only the server (service role key) can read or write.
alter table wallets enable row level security;
alter table signals enable row level security;
alter table events  enable row level security;

-- The project does not grant Data API access to new tables automatically,
-- so grant it to the server role only (not to anon or logged-in users).
grant usage on schema public to service_role;
grant select, insert, update, delete on wallets, signals, events to service_role;
grant usage, select on all sequences in schema public to service_role;
revoke all on wallets, signals, events from anon, authenticated;
