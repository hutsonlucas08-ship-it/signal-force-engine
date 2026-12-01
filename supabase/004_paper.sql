-- Signal Force paper copy-trader: leaders, a paper account, positions, fills and an equity curve.
-- PAPER ONLY: nothing here holds keys or touches a real wallet.

create table if not exists app_config (
  key   text primary key,
  value jsonb not null
);

create table if not exists leaders (
  wallet      text primary key,
  hit_rate    numeric,
  tokens      int,
  active      boolean not null default true,
  added_at    timestamptz not null default now(),
  benched_at  timestamptz,
  bench_reason text,
  copied      int not null default 0,
  wins        int not null default 0,
  paper_pnl   numeric not null default 0
);

create table if not exists paper_account (
  id               int primary key default 1 check (id = 1),
  start_equity     numeric not null default 1000,
  cash             numeric not null default 1000,
  realized_pnl     numeric not null default 0,
  fees_paid        numeric not null default 0,
  day              date not null default current_date,
  day_start_equity numeric not null default 1000,
  halted_until     timestamptz,
  updated_at       timestamptz not null default now()
);
insert into paper_account (id) values (1) on conflict (id) do nothing;

create table if not exists paper_positions (
  id             bigserial primary key,
  mint           text not null,
  symbol         text,
  pair_address   text,
  leader         text not null,
  signal_id      bigint,
  opened_at      timestamptz not null default now(),
  entry_price    numeric not null,          -- fill price after slippage
  ref_price      numeric,                   -- market price when the signal came in
  size_usd       numeric not null,
  qty            numeric not null,
  remaining_qty  numeric not null,
  peak_price     numeric not null,
  last_price     numeric,
  last_liquidity numeric,
  last_checked_at timestamptz,
  tp1_done       boolean not null default false,
  tp2_done       boolean not null default false,
  status         text not null default 'open',  -- open | closed
  closed_at      timestamptz,
  exit_reason    text,
  proceeds_usd   numeric not null default 0,
  realized_usd   numeric
);
create index if not exists paper_positions_open_idx on paper_positions (status, opened_at desc);
create unique index if not exists paper_positions_one_open_per_mint on paper_positions (mint) where status = 'open';

create table if not exists paper_fills (
  id          bigserial primary key,
  position_id bigint not null references paper_positions(id) on delete cascade,
  at          timestamptz not null default now(),
  side        text not null,       -- buy | sell
  qty         numeric not null,
  price       numeric not null,
  usd         numeric not null,
  fee_usd     numeric not null,
  reason      text
);

create table if not exists paper_equity (
  at      timestamptz primary key default now(),
  equity  numeric not null,
  open_positions int not null
);

alter table app_config      enable row level security;
alter table leaders         enable row level security;
alter table paper_account   enable row level security;
alter table paper_positions enable row level security;
alter table paper_fills     enable row level security;
alter table paper_equity    enable row level security;
grant select, insert, update, delete on app_config, leaders, paper_account, paper_positions, paper_fills, paper_equity to service_role;
grant usage, select on all sequences in schema public to service_role;
revoke all on app_config, leaders, paper_account, paper_positions, paper_fills, paper_equity from anon, authenticated;

-- Atomic money and leader-score updates (webhook and the 1-minute manager can run at the same time).
create or replace function paper_cash(p_delta numeric, p_fee numeric, p_realized numeric)
returns numeric language sql as $$
  update paper_account set cash = cash + p_delta, fees_paid = fees_paid + p_fee,
         realized_pnl = realized_pnl + p_realized, updated_at = now()
  where id = 1 returning cash;
$$;

create or replace function leader_result(p_wallet text, p_pnl numeric, p_win boolean)
returns void language sql as $$
  update leaders set paper_pnl = paper_pnl + p_pnl, wins = wins + p_win::int where wallet = p_wallet;
$$;

grant execute on function paper_cash(numeric, numeric, numeric), leader_result(text, numeric, boolean) to service_role;
revoke execute on function paper_cash(numeric, numeric, numeric), leader_result(text, numeric, boolean) from public, anon, authenticated;
