-- Critical Care Universe: access management (beta, 15-minute trial, subscription, payments).
-- Run in Supabase > SQL Editor. Idempotent: safe to run more than once. It does NOT touch auth.users.
-- It drops no table, column, function or data. Its only DROP statements are eight "drop trigger if exists" / "drop policy if exists" lines on the
-- triggers and policies of the tables it creates itself, so that running it again recreates them cleanly (they do nothing the first time).
-- Order, validated end to end on a throwaway PostgreSQL: the public.beta_access baseline -> THIS FILE (a01) -> ccu-payment-integrity-migration.sql (b01-b04)
-- -> ccu-razorpay-environment-isolation.sql (c01) -> beta-access-hardening.sql (d01). Apply each step only after its dependencies are verified. This file itself only
-- needs public.beta_access to exist (see section 2: it repeats the privilege rules and does not depend on beta-access-hardening.sql having been run).
-- Read the whole file before running it. Nothing here is deployed by the repository.
--
-- Who may write what:
--   * Browsers (anon / authenticated roles) may only READ their own rows. Every write comes from an Edge Function using the server key.
--   * Money tables keep their rows when an account is deleted (user_id becomes NULL, account_ref keeps the old id) so tax and refund
--     records stay auditable. The trial ledger keeps only a keyed hash of the email, never the email itself.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- shared helper
create or replace function public.ccu_touch_updated_at() returns trigger language plpgsql set search_path = public as $$
begin new.updated_at = now(); return new; end; $$;

-- ---------------------------------------------------------------- 1. central configuration (one row)
create table if not exists public.ccu_config (
  id                          int primary key default 1 check (id = 1),
  beta_program_active         boolean     not null default true,
  beta_access_mode            text        not null default 'open' check (beta_access_mode in ('open','selected','closed')),
  beta_start_date             timestamptz,
  beta_end_date               timestamptz,
  beta_shutdown_message       text,
  beta_shutdown_effective_at  timestamptz,
  plan_id                     text        not null default 'CCU_MONTHLY',
  plan_price_paise            int         not null default 58000 check (plan_price_paise > 0),   -- 58000 paise = Rs 580
  plan_currency               text        not null default 'INR' check (plan_currency = 'INR'),
  plan_period_days            int         not null default 30 check (plan_period_days between 1 and 366),
  trial_seconds               int         not null default 900 check (trial_seconds between 60 and 86400),
  grace_days                  int         not null default 3 check (grace_days between 0 and 30),
  updated_by                  text,
  updated_at                  timestamptz not null default now()
);
insert into public.ccu_config (id, beta_shutdown_message) values (1,
  'Thank you for being part of the Critical Care Universe beta programme. Your feedback has helped us improve the platform. Beta access will conclude on [date]. Continued access after this date will require an active subscription.')
on conflict (id) do nothing;
drop trigger if exists ccu_config_touch on public.ccu_config;
create trigger ccu_config_touch before update on public.ccu_config for each row execute function public.ccu_touch_updated_at();
alter table public.ccu_config enable row level security;
-- Read-only for signed-in users (price, plan and the closure notice are not secret). No write policy: only the server key writes.
drop policy if exists ccu_config_read on public.ccu_config;
create policy ccu_config_read on public.ccu_config for select to authenticated using (true);
revoke all on public.ccu_config from anon;
revoke insert, update, delete, truncate, references, trigger on public.ccu_config from authenticated;
grant select on public.ccu_config to authenticated;

-- ---------------------------------------------------------------- 2. beta_access: which approved doctors are "selected"
alter table public.beta_access add column if not exists beta_selected boolean not null default false;
-- A signed-in browser must never be able to approve itself: it may only READ its own row (same as beta-access-hardening.sql, repeated here so the
-- trial and beta rules do not depend on that script having been run). The admin Edge Functions write with the service role, which is not affected.
alter table public.beta_access enable row level security;
revoke all on table public.beta_access from anon;
revoke insert, update, delete, truncate, references, trigger on table public.beta_access from authenticated;
grant select on table public.beta_access to authenticated;
-- Existing approval records are never deleted or rewritten by beta shutdown. beta_selected only matters in 'selected' mode.

-- ---------------------------------------------------------------- 3. the free trial
create table if not exists public.user_trials (
  user_id            uuid primary key references auth.users(id) on delete cascade,
  trial_status       text        not null default 'not_started' check (trial_status in ('not_started','running','paused','expired')),
  trial_started_at   timestamptz,
  seconds_used       int         not null default 0 check (seconds_used >= 0),
  active_session_id  text,
  last_heartbeat_at  timestamptz,
  version            int         not null default 0,      -- compare-and-swap counter: two tabs can never both credit the same second
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
drop trigger if exists user_trials_touch on public.user_trials;
create trigger user_trials_touch before update on public.user_trials for each row execute function public.ccu_touch_updated_at();
alter table public.user_trials enable row level security;
drop policy if exists user_trials_read_own on public.user_trials;
create policy user_trials_read_own on public.user_trials for select to authenticated using (auth.uid() = user_id);
revoke all on public.user_trials from anon;
revoke insert, update, delete, truncate, references, trigger on public.user_trials from authenticated;
grant select on public.user_trials to authenticated;
create index if not exists user_trials_status_idx on public.user_trials (trial_status);

-- Survives account deletion: deleting and re-registering the same email does not reset the clock.
-- email_hash is HMAC-SHA256(lower(email)) with a server secret (TRIAL_PEPPER). The email itself is never stored here.
create table if not exists public.trial_email_ledger (
  email_hash   text primary key,
  seconds_used int         not null default 0 check (seconds_used >= 0),
  updated_at   timestamptz not null default now()
);
alter table public.trial_email_ledger enable row level security;   -- no policy: invisible to browsers
revoke all on public.trial_email_ledger from anon, authenticated;

-- ---------------------------------------------------------------- 4. subscriptions (entitlement) and mandates (separate columns)
create table if not exists public.user_subscriptions (
  id                     uuid primary key default gen_random_uuid(),
  user_id                uuid references auth.users(id) on delete set null,
  account_ref            uuid not null,                                      -- the user id as it was; kept after the account is deleted
  platform               text not null check (platform in ('web','google_play','apple')),
  product_id             text not null default 'CCU_MONTHLY',
  purchase_reference     text not null,                                      -- Razorpay subscription/order id, Play purchase token, Apple original transaction id
  transaction_reference  text,                                               -- latest payment / order / transaction id
  subscription_status    text not null default 'pending' check (subscription_status in ('pending','active','in_grace','on_hold','expired','refunded','revoked')),
  mandate_status         text not null default 'none'    check (mandate_status in ('none','pending','active','cancelled','halted','failed')),
  auto_renew_status      boolean not null default false,
  purchase_date          timestamptz,
  expiry_date            timestamptz,
  grace_until            timestamptz,
  verification_status    text not null default 'pending' check (verification_status in ('pending','verified','failed')),
  last_event_at          timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (platform, purchase_reference)
);
create index if not exists user_subscriptions_user_idx   on public.user_subscriptions (user_id);
create index if not exists user_subscriptions_expiry_idx on public.user_subscriptions (expiry_date);
drop trigger if exists user_subscriptions_touch on public.user_subscriptions;
create trigger user_subscriptions_touch before update on public.user_subscriptions for each row execute function public.ccu_touch_updated_at();
alter table public.user_subscriptions enable row level security;
drop policy if exists user_subscriptions_read_own on public.user_subscriptions;
create policy user_subscriptions_read_own on public.user_subscriptions for select to authenticated using (auth.uid() = user_id);
revoke all on public.user_subscriptions from anon;
revoke insert, update, delete, truncate, references, trigger on public.user_subscriptions from authenticated;
grant select on public.user_subscriptions to authenticated;

-- ---------------------------------------------------------------- 5. payment transactions (no card data, ever)
create table if not exists public.payment_transactions (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid references auth.users(id) on delete set null,
  account_ref         uuid not null,
  gateway             text not null check (gateway in ('razorpay','google_play','apple')),
  transaction_id      text,                                                  -- the gateway's payment id (null until a payment exists)
  order_id            text,                                                  -- the gateway's order or subscription id
  amount_paise        int  not null check (amount_paise >= 0),
  currency            text not null default 'INR' check (currency = 'INR'),
  payment_method      text,                                                  -- masked, for example "card ****4242", "upi", "netbanking"
  payment_status      text not null default 'created' check (payment_status in ('created','pending','authorized','captured','failed','refunded','partially_refunded')),
  plan_id             text not null default 'CCU_MONTHLY',
  purchase_reference  text,
  settlement_status   text,                                                  -- as reported by the gateway, for the dashboard
  refunded_paise      int  not null default 0 check (refunded_paise >= 0),
  failure_reason      text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index if not exists payment_transactions_gw_txn_uq   on public.payment_transactions (gateway, transaction_id) where transaction_id is not null;
create unique index if not exists payment_transactions_gw_order_uq on public.payment_transactions (gateway, order_id) where order_id is not null and transaction_id is null;
create index if not exists payment_transactions_user_idx    on public.payment_transactions (user_id, created_at desc);
create index if not exists payment_transactions_status_idx  on public.payment_transactions (payment_status, created_at desc);
drop trigger if exists payment_transactions_touch on public.payment_transactions;
create trigger payment_transactions_touch before update on public.payment_transactions for each row execute function public.ccu_touch_updated_at();
alter table public.payment_transactions enable row level security;
drop policy if exists payment_transactions_read_own on public.payment_transactions;
create policy payment_transactions_read_own on public.payment_transactions for select to authenticated using (auth.uid() = user_id);
revoke all on public.payment_transactions from anon;
revoke insert, update, delete, truncate, references, trigger on public.payment_transactions from authenticated;
grant select on public.payment_transactions to authenticated;

-- ---------------------------------------------------------------- 6. webhook idempotency and the audit log (server only)
create table if not exists public.payment_events (
  event_key    text primary key,          -- "razorpay:<event id>" or "<gateway>:<notification uuid>": a repeated delivery is a no-op
  gateway      text not null,
  event_type   text not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  outcome      text
);
alter table public.payment_events enable row level security;
revoke all on public.payment_events from anon, authenticated;

create table if not exists public.access_audit_log (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  actor   text not null,                  -- an administrator email, "system", or "gateway:<name>"
  action  text not null,
  target  text,
  detail  jsonb not null default '{}'::jsonb
);
create index if not exists access_audit_log_at_idx on public.access_audit_log (at desc);
alter table public.access_audit_log enable row level security;
revoke all on public.access_audit_log from anon, authenticated;
-- The identity sequence behind "id" is server-only too. New sequences receive Supabase's default grants for anon and authenticated, so remove them here.
-- service_role keeps its default privileges on it (the Edge Functions write audit rows with the server key). No other sequence is touched.
revoke all on sequence public.access_audit_log_id_seq from anon, authenticated;

-- ---------------------------------------------------------------- 7. checks to run afterwards (read-only)
-- select tablename, rowsecurity from pg_tables where schemaname='public' and tablename in ('ccu_config','user_trials','trial_email_ledger','user_subscriptions','payment_transactions','payment_events','access_audit_log');   -- all true
-- select grantee, table_name, privilege_type from information_schema.role_table_grants where table_schema='public' and grantee in ('anon','authenticated') and table_name in ('ccu_config','user_trials','user_subscriptions','payment_transactions');   -- only SELECT for authenticated
