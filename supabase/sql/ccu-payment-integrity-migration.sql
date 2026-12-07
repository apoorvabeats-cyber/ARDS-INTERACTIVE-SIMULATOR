-- Critical Care Universe: payment integrity (PR 59 remediation).
-- Run in Supabase > SQL Editor AFTER ccu-access-migration.sql. Read it first. Nothing here is deployed by the repository.
-- It is additive and idempotent: it creates tables, columns, indexes and functions, backfills the new ledger from payments that already exist,
-- and it deletes no row and drops no table, column or data. Its DROP statements are exactly these:
--   (a) "drop trigger if exists" (10) and "drop policy if exists" (2) on objects that THIS file creates, each re-created straight afterwards;
--   (b) "drop function if exists" for the one earlier signature of ccu_store_commit(...) that had no store environment (a no-op if it was never installed);
--   (c) the CHECK constraint on user_subscriptions.mandate_status, dropped and re-created to also allow 'cancel_requested'; a second loop drops and
--       re-creates the status CHECK constraint of payment_mandates, a table this file creates itself (the end result is identical, so nothing changes).
-- If it finds duplicate subscription rows it stops with a clear message and changes nothing.
-- It is NOT automatically reversible: it rewrites some existing rows (see "What cannot be rolled back" in supabase/README-access.md).
-- The ORIGINAL state of every payment row and subscription row is copied, before anything is changed, into ccu_legacy_payment_snapshot and
-- ccu_legacy_subscription_snapshot, and the view ccu_migration_report compares that snapshot with the result (run it before you accept the migration).
--
-- What it adds
--   1. payment_periods      the payment-period ledger: one row per successful payment with the month it pays for
--   2. payment_reversals    refunds and lost disputes, deduplicated by the provider's own refund / dispute id
--   3. payment_disputes     dispute records and their event history
--   4. payment_mandates     every provider auto-renewal mandate, with its own status history; auto_renew_consents keeps the consent
--   5. ccu_plan_versions    the price is tied to a plan version; ccu_config can no longer drift from it
--   6. SQL functions        settle a payment, record a reversal or dispute, change a mandate: each runs as ONE transaction
--
-- Time model (website payments): one month is one calendar month in UTC (31 Jan + 1 month = 28/29 Feb). A payment made while a paid period
-- is still running starts when that period ends. A payment for an auto-renew cycle uses the provider's own cycle dates when they are valid.

-- ================================================================ 0. safety check
do $$ begin
  if exists (select 1 from public.user_subscriptions where user_id is not null group by user_id, platform having count(*) > 1) then
    raise exception 'ccu: user_subscriptions has more than one row for the same user and platform. Nothing was changed. Keep the row with the latest expiry_date for each pair, delete the others, then run this script again.';
  end if;
end $$;

-- ================================================================ 1. columns on existing tables
alter table public.user_subscriptions add column if not exists version int not null default 0;     -- compare-and-swap counter for non-payment updates
create unique index if not exists user_subscriptions_user_platform_uq on public.user_subscriptions (user_id, platform) where user_id is not null;

do $$ declare c text; begin                                             -- allow the new 'cancel_requested' mandate state
  for c in select conname from pg_constraint where conrelid = 'public.user_subscriptions'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%mandate_status%' loop
    execute format('alter table public.user_subscriptions drop constraint %I', c);
  end loop;
  alter table public.user_subscriptions add constraint user_subscriptions_mandate_status_check
    check (mandate_status in ('none','pending','active','cancel_requested','cancelled','halted','failed'));
end $$;

alter table public.payment_transactions add column if not exists kind          text not null default 'order' check (kind in ('order','subscription','renewal','store'));
alter table public.payment_transactions add column if not exists captured_at   timestamptz;
alter table public.payment_transactions add column if not exists captured_at_basis     text;       -- where captured_at came from (see below)
alter table public.payment_transactions add column if not exists captured_at_estimated boolean not null default false;   -- true = an ESTIMATE, false = recorded by our server (or the provider) at the time
alter table public.payment_transactions add column if not exists applied_at    timestamptz;          -- set in the same transaction that grants the entitlement
alter table public.payment_transactions add column if not exists apply_error   text;
alter table public.payment_transactions add column if not exists plan_version  int not null default 1;
alter table public.payment_transactions add column if not exists store_price_micros bigint;          -- Google Play / App Store: the price the STORE reported (millionths of a currency unit); null = not reported
alter table public.payment_transactions add column if not exists store_currency     text;

-- 1b. Take the snapshot of the legacy state BEFORE any existing row is updated. Every estimate below is computed from this snapshot, never from a live row:
--     the updates in this file fire the updated_at trigger, so a live updated_at is NOT evidence of anything once they have run.
create table if not exists public.ccu_migration_meta (key text primary key, at timestamptz not null);
insert into public.ccu_migration_meta (key, at) values ('payment_integrity_first_run', clock_timestamp()) on conflict (key) do nothing;
create table if not exists public.ccu_legacy_payment_snapshot (
  payment_tx_id uuid primary key, user_id uuid, gateway text, transaction_id text, order_id text, amount_paise int, payment_status text, refunded_paise int,
  created_at timestamptz, updated_at timestamptz, snapshot_at timestamptz not null default now());
create table if not exists public.ccu_legacy_subscription_snapshot (
  sub_id uuid primary key, user_id uuid, platform text, row_data jsonb not null, snapshot_at timestamptz not null default now());
insert into public.ccu_legacy_payment_snapshot (payment_tx_id, user_id, gateway, transaction_id, order_id, amount_paise, payment_status, refunded_paise, created_at, updated_at)
  select t.id, t.user_id, t.gateway, t.transaction_id, t.order_id, t.amount_paise, t.payment_status, t.refunded_paise, t.created_at, t.updated_at
    from public.payment_transactions t where t.created_at <= (select at from public.ccu_migration_meta where key = 'payment_integrity_first_run')
  on conflict (payment_tx_id) do nothing;
insert into public.ccu_legacy_subscription_snapshot (sub_id, user_id, platform, row_data)
  select s.id, s.user_id, s.platform, to_jsonb(s) from public.user_subscriptions s where s.created_at <= (select at from public.ccu_migration_meta where key = 'payment_integrity_first_run')
  on conflict (sub_id) do nothing;
alter table public.ccu_migration_meta enable row level security;            revoke all on public.ccu_migration_meta from anon, authenticated;
alter table public.ccu_legacy_payment_snapshot enable row level security;      revoke all on public.ccu_legacy_payment_snapshot from anon, authenticated;
alter table public.ccu_legacy_subscription_snapshot enable row level security; revoke all on public.ccu_legacy_subscription_snapshot from anon, authenticated;

update public.payment_transactions set kind = 'subscription' where kind = 'order' and order_id like 'sub\_%' and transaction_id is null;
update public.payment_transactions set kind = 'renewal'      where kind = 'order' and order_id like 'sub\_%' and transaction_id is not null;
update public.payment_transactions set kind = 'store'        where gateway <> 'razorpay' and kind <> 'store';

-- 1c. Capture time of payments recorded by the OLD code (the old schema did not store it). Best evidence first; every value says where it came from.
--       audit_log            our server wrote "payment_captured" for this payment id when it applied the payment: recorded at the time (NOT an estimate)
--       renewal_row_created  an auto-renewal charge row is inserted by our server when the charge arrives (NOT an estimate)
--       order_updated_at     an order-based payment: the row was updated when it was captured, but it can also be touched later, so the value is capped at order time + 1 day (ESTIMATE)
--       order_created_at     a payment that was refunded later (updated_at is then the refund time) or whose evidence is missing: the order time (ESTIMATE)
update public.payment_transactions t set
  captured_at = ev.at, captured_at_basis = ev.basis, captured_at_estimated = ev.estimated
  from (
    select s.payment_tx_id id,
           case when a.at is not null then a.at
                when t2.kind = 'renewal' then s.created_at
                when s.payment_status = 'captured' then least(s.updated_at, s.created_at + interval '1 day')
                else s.created_at end as at,
           case when a.at is not null then 'audit_log'
                when t2.kind = 'renewal' then 'renewal_row_created'
                when s.payment_status = 'captured' then 'order_updated_at'
                else 'order_created_at' end as basis,
           (a.at is null and t2.kind <> 'renewal') as estimated
      from public.ccu_legacy_payment_snapshot s
      join public.payment_transactions t2 on t2.id = s.payment_tx_id
      left join lateral (select min(l.at) as at from public.access_audit_log l where l.action = 'payment_captured' and l.target = s.transaction_id and l.at >= s.created_at) a on true
     where t2.captured_at is null and s.payment_status in ('captured','partially_refunded','refunded') and s.gateway = 'razorpay'
  ) ev
 where t.id = ev.id;
update public.payment_transactions t set captured_at = s.created_at, captured_at_basis = 'row_created_at', captured_at_estimated = true
  from public.ccu_legacy_payment_snapshot s where s.payment_tx_id = t.id and t.captured_at is null and s.gateway <> 'razorpay' and s.payment_status in ('captured','partially_refunded','refunded');
update public.payment_transactions set applied_at = coalesce(applied_at, captured_at, now()) where gateway <> 'razorpay' and applied_at is null and transaction_id is not null;

-- one OPEN website order per account at a time (check-then-insert is replaced by this constraint)
update public.payment_transactions t set payment_status = 'failed', failure_reason = 'superseded_open_order'
 where t.gateway = 'razorpay' and t.kind = 'order' and t.payment_status = 'created' and t.transaction_id is null
   and exists (select 1 from public.payment_transactions n where n.user_id = t.user_id and n.gateway = 'razorpay' and n.kind = 'order' and n.payment_status = 'created' and n.transaction_id is null and (n.created_at, n.id) > (t.created_at, t.id));
create unique index if not exists payment_transactions_one_open_order_uq on public.payment_transactions (user_id)
  where gateway = 'razorpay' and kind = 'order' and payment_status = 'created' and transaction_id is null and user_id is not null;

-- ================================================================ 2. plan versions (the price is not editable on its own)
create table if not exists public.ccu_plan_versions (
  version           int primary key,
  plan_id           text not null,
  price_paise       int  not null check (price_paise > 0),
  currency          text not null default 'INR' check (currency = 'INR'),
  provider_plan_ref text,                                  -- the Razorpay plan id this version bills through (informational; the secret RAZORPAY_PLAN_ID is what is used)
  active            boolean not null default false,
  note              text,
  created_at        timestamptz not null default now()
);
create unique index if not exists ccu_plan_versions_one_active_uq on public.ccu_plan_versions (plan_id) where active;
insert into public.ccu_plan_versions (version, plan_id, price_paise, active, note) values (1, 'CCU_MONTHLY', 58000, true, 'Rs 580 per month') on conflict (version) do nothing;
alter table public.ccu_plan_versions enable row level security;
revoke all on public.ccu_plan_versions from anon, authenticated;

create or replace function public.ccu_config_price_lock() returns trigger language plpgsql set search_path = public as $$
begin
  if new.plan_price_paise is distinct from old.plan_price_paise or new.plan_id is distinct from old.plan_id then
    if not exists (select 1 from public.ccu_plan_versions v where v.active and v.plan_id = new.plan_id and v.price_paise = new.plan_price_paise) then
      raise exception 'ccu: the price and plan can only be changed to match an ACTIVE row of ccu_plan_versions (add a new plan version and a matching provider plan first)';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists ccu_config_price_lock_trg on public.ccu_config;
create trigger ccu_config_price_lock_trg before update on public.ccu_config for each row execute function public.ccu_config_price_lock();

-- ================================================================ 3. the payment-period ledger
create table if not exists public.payment_periods (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid references auth.users(id) on delete set null,
  account_ref     uuid not null,
  gateway         text not null check (gateway = 'razorpay'),
  payment_id      text not null,
  order_ref       text,                                     -- the order id, or the subscription id for an auto-renew charge
  tx_id           uuid references public.payment_transactions(id),
  amount_paise    int  not null check (amount_paise >= 0),
  currency        text not null default 'INR' check (currency = 'INR'),
  plan_version    int  not null default 1,
  captured_at     timestamptz not null,                     -- when OUR server verified the capture; fixed once, so replays are stable
  captured_at_basis     text,                               -- where captured_at came from (audit_log, renewal_row_created, order_updated_at, order_created_at; null = recorded live by the new code)
  captured_at_estimated boolean not null default false,     -- true = captured_at is an ESTIMATE (historical payment recorded by the old code without a capture time)
  legacy          boolean not null default false,           -- true = copied in from a payment recorded by the old code
  provider_start  timestamptz,                              -- the provider's own cycle dates, when the provider sent valid ones
  provider_end    timestamptz,
  period_start    timestamptz,                              -- what this payment pays for (recomputed by ccu_replay_web)
  period_end      timestamptz,
  status          text not null default 'valid' check (status in ('valid','reversed')),
  payment_status  text not null default 'captured',         -- mirrors payment_transactions.payment_status
  reversal_status text not null default 'none' check (reversal_status in ('none','partial','full')),
  reversed_paise  int  not null default 0 check (reversed_paise >= 0),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (gateway, payment_id)
);
alter table public.payment_periods add column if not exists captured_at_basis text;
alter table public.payment_periods add column if not exists captured_at_estimated boolean not null default false;
alter table public.payment_periods add column if not exists legacy boolean not null default false;
create index if not exists payment_periods_user_idx on public.payment_periods (user_id, captured_at);
drop trigger if exists payment_periods_touch on public.payment_periods;
create trigger payment_periods_touch before update on public.payment_periods for each row execute function public.ccu_touch_updated_at();
alter table public.payment_periods enable row level security;
drop policy if exists payment_periods_read_own on public.payment_periods;
create policy payment_periods_read_own on public.payment_periods for select to authenticated using (auth.uid() = user_id);
revoke all on public.payment_periods from anon;
revoke insert, update, delete, truncate, references, trigger on public.payment_periods from authenticated;
grant select on public.payment_periods to authenticated;

-- ================================================================ 3b. entitlement floors: paid time that existed BEFORE this migration is never taken away by it
create table if not exists public.entitlement_floors (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid references auth.users(id) on delete set null,
  account_ref   uuid not null,
  paid_through  timestamptz not null,                       -- the paid-through date the account had before the migration (operator adjustments included)
  grace_until   timestamptz,                                -- a legacy grace period that was still running; PRESERVED, never newly granted
  computed_through timestamptz,                             -- what the ledger alone would give for the legacy payments (information only: it is NOT applied)
  source        text not null default 'legacy_expiry',
  reason        text not null,
  created_at    timestamptz not null default now(),
  adjusted_at   timestamptz,
  adjust_note   text,
  voided_at     timestamptz,                                -- set only by an auditable reversal or an administrator's written decision
  voided_reason text
);
create unique index if not exists entitlement_floors_one_active_uq on public.entitlement_floors (user_id) where voided_at is null and user_id is not null;
alter table public.entitlement_floors enable row level security;
revoke all on public.entitlement_floors from anon, authenticated;

-- ================================================================ 4. reversals and disputes
create table if not exists public.payment_reversals (
  id            uuid primary key default gen_random_uuid(),
  gateway       text not null,
  reversal_id   text not null,                              -- the provider's refund id (rfnd_...) or dispute id (disp_...): THIS is the dedupe key
  kind          text not null check (kind in ('refund','dispute')),
  payment_id    text not null,
  user_id       uuid,
  amount_paise  int  not null default 0 check (amount_paise >= 0),
  status        text not null,                              -- as the provider reports it
  counted_paise int  not null default 0 check (counted_paise >= 0),   -- the part that counts: a processed refund, or a LOST dispute. Everything else counts 0
  over_capture  boolean not null default false,            -- true = the provider reported more than the payment amount in total; only the remainder is counted
  last_event_at timestamptz,
  applied_at    timestamptz,                                -- null while the payment itself is not recorded yet (reversal arrived first)
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (gateway, reversal_id)
);
alter table public.payment_reversals add column if not exists over_capture boolean not null default false;
create index if not exists payment_reversals_payment_idx on public.payment_reversals (gateway, payment_id);
do $$ begin                                                -- a reversal is ALWAYS the provider's own refund or dispute id: nothing synthetic can be counted
  if not exists (select 1 from pg_constraint where conrelid = 'public.payment_reversals'::regclass and conname = 'payment_reversals_id_format') then
    alter table public.payment_reversals add constraint payment_reversals_id_format check (reversal_id ~ '^(rfnd|disp)_[A-Za-z0-9]{6,60}$');
  end if;
end $$;
/** Database-level invariant: the amounts counted against one payment can never add up to more than the payment itself (checked at commit). */
create or replace function public.ccu_reversal_invariant() returns trigger language plpgsql set search_path = public as $$
declare amt int; tot int;
begin
  select amount_paise into amt from public.payment_transactions where gateway = new.gateway and transaction_id = new.payment_id;
  if amt is null then return null; end if;
  select coalesce(sum(counted_paise), 0) into tot from public.payment_reversals where gateway = new.gateway and payment_id = new.payment_id;
  if tot > amt then raise exception 'ccu: reversals counted (%) exceed the captured amount (%) of payment %', tot, amt, new.payment_id; end if;
  return null;
end $$;
drop trigger if exists ccu_reversal_invariant_trg on public.payment_reversals;
create constraint trigger ccu_reversal_invariant_trg after insert or update on public.payment_reversals deferrable initially deferred for each row execute function public.ccu_reversal_invariant();

create table if not exists public.payment_disputes (
  id                    uuid primary key default gen_random_uuid(),
  gateway               text not null,
  dispute_id            text not null,
  payment_id            text not null,
  user_id               uuid,
  account_ref           uuid,
  amount_paise          int,
  currency              text,
  amount_deducted_paise int not null default 0,
  status                text not null,                      -- as the provider reports it (open, under_review, won, lost, closed)
  phase                 text,
  reason_code           text,
  respond_by            timestamptz,
  provider_created_at   timestamptz,
  last_event_at         timestamptz,
  linked                boolean not null default false,     -- false until the payment is found in our records
  conflict              boolean not null default false,     -- a different final outcome arrived after a final outcome
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (gateway, dispute_id)
);
create table if not exists public.payment_dispute_events (
  event_key   text primary key,                             -- "razorpay:<event id>": a repeated delivery is a no-op
  gateway     text not null,
  dispute_id  text not null,
  event_type  text not null,
  status      text,
  event_at    timestamptz,
  received_at timestamptz not null default now(),
  outcome     text
);
create index if not exists payment_dispute_events_dispute_idx on public.payment_dispute_events (dispute_id, received_at);

-- ================================================================ 5. auto-renew consent and mandates
create table if not exists public.auto_renew_consents (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid references auth.users(id) on delete set null,
  account_ref         uuid not null,
  plan_id             text not null,
  plan_version        int  not null,
  terms_version       text not null,
  consent_version     text not null,                        -- an immutable reference to the wording the person saw
  consent_text_sha256 text not null,                        -- fingerprint of that wording
  auto_renew          boolean not null default true,
  consented_at        timestamptz not null default now(),
  provider_ref        text                                  -- the Razorpay subscription (mandate) id, set once it exists
);
create or replace function public.ccu_consent_immutable() returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'DELETE' then raise exception 'ccu: consent records cannot be deleted'; end if;
  if (to_jsonb(new) - 'provider_ref') is distinct from (to_jsonb(old) - 'provider_ref') or (old.provider_ref is not null and new.provider_ref is distinct from old.provider_ref) then
    raise exception 'ccu: consent records are immutable';
  end if;
  return new;
end $$;
drop trigger if exists auto_renew_consents_immutable on public.auto_renew_consents;
create trigger auto_renew_consents_immutable before update or delete on public.auto_renew_consents for each row execute function public.ccu_consent_immutable();

create table if not exists public.payment_mandates (
  id                     uuid primary key default gen_random_uuid(),
  user_id                uuid references auth.users(id) on delete set null,
  account_ref            uuid not null,
  gateway                text not null default 'razorpay',
  provider_ref           text not null,                     -- sub_...
  consent_id             uuid references public.auto_renew_consents(id),
  plan_id                text not null default 'CCU_MONTHLY',
  plan_version           int  not null default 1,
  status                 text not null default 'created' check (status in ('created','authenticated','active','pending','halted','cancel_requested','cancelled','completed','superseded','abandoned','unverified')),
  reconcile_required     boolean not null default false,    -- true = our record of this mandate is historical; the provider's current status has not been read yet
  evidence               text,                              -- legacy_row_<status> | legacy_row_auto_renew_flag | recent_renewal | renewal_history_only : why the mandate exists
  source                 text not null default 'checkout',  -- checkout | legacy_backfill | adopted_on_charge
  reconciled_at          timestamptz,
  provider_status        text,                              -- the last status the provider itself reported
  activated_at           timestamptz,
  cancel_requested_at    timestamptz,
  provider_confirmed_at  timestamptz,                       -- when the provider confirmed the cancellation request
  cancelled_at           timestamptz,
  last_error             text,
  last_event_at          timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (gateway, provider_ref)
);
alter table public.payment_mandates add column if not exists reconcile_required boolean not null default false;
alter table public.payment_mandates add column if not exists evidence text;
alter table public.payment_mandates add column if not exists source text not null default 'checkout';
alter table public.payment_mandates add column if not exists reconciled_at timestamptz;
do $$ declare c text; begin
  for c in select conname from pg_constraint where conrelid = 'public.payment_mandates'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%cancel_requested%' loop
    execute format('alter table public.payment_mandates drop constraint %I', c);
  end loop;
  alter table public.payment_mandates add constraint payment_mandates_status_check
    check (status in ('created','authenticated','active','pending','halted','cancel_requested','cancelled','completed','superseded','abandoned','unverified'));
end $$;
create unique index if not exists payment_mandates_one_open_uq on public.payment_mandates (user_id) where status in ('created','authenticated','active','pending') and user_id is not null;
create table if not exists public.payment_mandate_events (
  id         bigint generated always as identity primary key,
  mandate_id uuid not null references public.payment_mandates(id),
  at         timestamptz not null default now(),
  event      text not null,
  detail     jsonb not null default '{}'::jsonb
);

/** Consent and what became of it, in one place: the consent record is immutable, the status and the cancellation (with the provider's confirmation) come from the mandate it created. */
create or replace view public.auto_renew_consent_status as
  select c.id as consent_id, c.user_id, c.plan_id, c.plan_version, c.terms_version, c.consent_version, c.consent_text_sha256, c.consented_at, c.provider_ref as provider_mandate_ref,
         m.status as consent_status, m.cancel_requested_at, m.cancelled_at, m.provider_confirmed_at, m.provider_status
    from public.auto_renew_consents c left join public.payment_mandates m on m.consent_id = c.id;
revoke all on public.auto_renew_consent_status from anon, authenticated;


do $$ declare t text; begin
  foreach t in array array['payment_reversals','payment_disputes','payment_dispute_events','auto_renew_consents','payment_mandates','payment_mandate_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
end $$;
drop trigger if exists payment_mandates_touch on public.payment_mandates;
create trigger payment_mandates_touch before update on public.payment_mandates for each row execute function public.ccu_touch_updated_at();
drop trigger if exists payment_reversals_touch on public.payment_reversals;
create trigger payment_reversals_touch before update on public.payment_reversals for each row execute function public.ccu_touch_updated_at();
drop trigger if exists payment_disputes_touch on public.payment_disputes;
create trigger payment_disputes_touch before update on public.payment_disputes for each row execute function public.ccu_touch_updated_at();

-- ================================================================ 6. functions (each is one transaction)
create or replace function public.ccu_add_month(ts timestamptz) returns timestamptz language sql immutable as
$$ select ((ts at time zone 'UTC') + interval '1 month') at time zone 'UTC' $$;

create or replace function public.ccu_audit(p_actor text, p_action text, p_target text, p_detail jsonb) returns void language sql set search_path = public as
$$ insert into public.access_audit_log (actor, action, target, detail) values (coalesce(p_actor,'system'), p_action, p_target, coalesce(p_detail,'{}'::jsonb)) $$;

create or replace function public.ccu_lock_user(p_user uuid) returns void language sql as
$$ select pg_advisory_xact_lock(hashtextextended('ccu-user:' || p_user::text, 0)) $$;

/** Replays the account's VALID payments in the order they were captured and assigns each its period. Returns the paid-through instant (null if none).
    An active entitlement floor (a paid-through date from before the migration) is the starting point: the old, estimated payments only get an informational period, and new payments chain after it. */
create or replace function public.ccu_replay_web(p_user uuid) returns timestamptz language plpgsql set search_path = public as $$
declare r record; cur timestamptz := null; lcur timestamptz := null; fl timestamptz; s timestamptz; e timestamptz;
begin
  select paid_through into fl from public.entitlement_floors where user_id = p_user and voided_at is null;
  cur := fl;
  for r in select id, captured_at, provider_start, provider_end, legacy from public.payment_periods where user_id = p_user and status = 'valid' order by captured_at, created_at, id loop
    if fl is not null and r.legacy then
      s := greatest(coalesce(r.provider_start, r.captured_at), coalesce(lcur, '-infinity'::timestamptz));
      if r.provider_start is not null and r.provider_end is not null and s = r.provider_start then e := r.provider_end; else e := public.ccu_add_month(s); end if;
      lcur := e;
    else
      s := greatest(coalesce(r.provider_start, r.captured_at), coalesce(cur, '-infinity'::timestamptz));
      if r.provider_start is not null and r.provider_end is not null and s = r.provider_start then e := r.provider_end; else e := public.ccu_add_month(s); end if;
      cur := e;
    end if;
    update public.payment_periods set period_start = s, period_end = e where id = r.id and (period_start is distinct from s or period_end is distinct from e);
  end loop;
  return cur;
end $$;

/** Where the OLD (legacy, possibly estimated) payments of an account alone would end, optionally leaving one payment out. Read-only. */
create or replace function public.ccu_legacy_chain_end(p_user uuid, p_exclude text default null) returns timestamptz language plpgsql set search_path = public as $$
declare r record; lcur timestamptz := null; s timestamptz;
begin
  for r in select payment_id, captured_at, provider_start, provider_end from public.payment_periods where user_id = p_user and legacy and status = 'valid' and payment_id is distinct from p_exclude order by captured_at, created_at, id loop
    s := greatest(coalesce(r.provider_start, r.captured_at), coalesce(lcur, '-infinity'::timestamptz));
    if r.provider_start is not null and r.provider_end is not null and s = r.provider_start then lcur := r.provider_end; else lcur := public.ccu_add_month(s); end if;
  end loop;
  return lcur;
end $$;

create or replace function public.ccu_sync_web(p_user uuid) returns jsonb language plpgsql set search_path = public as $$
declare cur timestamptz; any_valid boolean; any_reversed boolean; last_pay text; first_cap timestamptz; m_status text; has_live boolean; sub_status text; old record; fl record; grace timestamptz := null; had_row boolean;
begin
  cur := public.ccu_replay_web(p_user);
  select * into fl from public.entitlement_floors where user_id = p_user and voided_at is null;
  select exists (select 1 from public.payment_periods where user_id = p_user and status = 'valid'), exists (select 1 from public.payment_periods where user_id = p_user and status = 'reversed') into any_valid, any_reversed;
  select payment_id into last_pay from public.payment_periods where user_id = p_user and status = 'valid' order by captured_at desc, id desc limit 1;
  select min(captured_at) into first_cap from public.payment_periods where user_id = p_user and status = 'valid';
  -- What the account shows for auto-renewal follows the mandate records. A mandate that is only 'unverified' counts as ON only when there is evidence it is live (a recent charge, or the old row said auto-renew was on).
  select exists (select 1 from public.payment_mandates where user_id = p_user and (status = 'active' or (status = 'unverified' and evidence in ('recent_renewal','legacy_row_auto_renew_flag')))) into has_live;
  select coalesce((select case when status = 'unverified' then (case when evidence in ('recent_renewal','legacy_row_auto_renew_flag') then 'active' else 'none' end)
                               else case status when 'active' then 'active' when 'cancel_requested' then 'cancel_requested' when 'pending' then 'pending' when 'authenticated' then 'pending' when 'created' then 'pending'
                                      when 'halted' then 'halted' when 'cancelled' then 'cancelled' when 'completed' then 'cancelled' else 'none' end end
                     from public.payment_mandates where user_id = p_user and status not in ('abandoned','superseded')
                    order by case status when 'active' then 1 when 'pending' then 2 when 'authenticated' then 3 when 'created' then 4 when 'cancel_requested' then 5 when 'halted' then 6 when 'unverified' then 7 else 8 end, created_at desc limit 1), 'none') into m_status;
  select * into old from public.user_subscriptions where user_id = p_user and platform = 'web';
  had_row := found;
  if not had_row and cur is null then return jsonb_build_object('synced', false); end if;
  sub_status := case when cur is null then 'refunded'
                     when cur > now() then 'active'
                     when fl.grace_until is not null and fl.grace_until > now() then 'in_grace'                       -- a legacy grace period that was already running: preserved, never newly granted
                     when had_row and old.subscription_status in ('refunded','revoked') then old.subscription_status
                     when not any_valid and any_reversed then 'refunded'
                     else 'expired' end;
  if sub_status = 'in_grace' then grace := fl.grace_until; end if;
  insert into public.user_subscriptions as us (user_id, account_ref, platform, product_id, purchase_reference, transaction_reference, subscription_status, mandate_status, auto_renew_status,
                                               purchase_date, expiry_date, grace_until, verification_status, last_event_at, version)
  values (p_user, p_user, 'web', 'CCU_MONTHLY', 'web:' || p_user::text, last_pay, sub_status, m_status, has_live, first_cap, cur, grace, 'verified', now(), 0)
  on conflict (user_id, platform) where user_id is not null do update set
    transaction_reference = coalesce(excluded.transaction_reference, us.transaction_reference),
    subscription_status   = excluded.subscription_status,
    mandate_status        = excluded.mandate_status,
    auto_renew_status     = excluded.auto_renew_status,
    purchase_date         = coalesce(us.purchase_date, excluded.purchase_date),                       -- an existing purchase date is kept
    expiry_date           = case when cur is not null then cur else least(coalesce(us.expiry_date, now()), now()) end,
    grace_until           = excluded.grace_until,
    verification_status   = 'verified',
    last_event_at         = now(),
    version               = us.version + 1
  where us.subscription_status is distinct from excluded.subscription_status or us.mandate_status is distinct from excluded.mandate_status or us.auto_renew_status is distinct from excluded.auto_renew_status
     or us.expiry_date is distinct from (case when cur is not null then cur else least(coalesce(us.expiry_date, now()), now()) end) or us.grace_until is distinct from excluded.grace_until
     or us.transaction_reference is distinct from coalesce(excluded.transaction_reference, us.transaction_reference) or us.verification_status is distinct from 'verified';   -- a recalculation that finds nothing to change writes nothing (no version bump)
  return jsonb_build_object('synced', true, 'expiry', (select expiry_date from public.user_subscriptions where user_id = p_user and platform = 'web'), 'status', sub_status, 'mandate', m_status);
end $$;

/** Recomputes how much of a payment has been reversed, from ALL its reversal rows, and applies only that payment's effect to the ledger.
    The total counted can never exceed the payment amount: rows are counted in the order they were recorded and the remainder is capped (over_capture = true, the administrators are told). */
create or replace function public.ccu_recompute_payment(p_gateway text, p_payment_id text, p_actor text, p_reason text) returns jsonb language plpgsql set search_path = public as $$
declare tx record; rv record; per record; fl record; total int := 0; raw int; allowed int; over boolean := false; full_rev boolean; prev_reversed int; prev_status text; sync jsonb;
        before_chain timestamptz; after_chain timestamptz; floor_note jsonb := null; new_floor timestamptz;
begin
  select * into tx from public.payment_transactions where gateway = p_gateway and transaction_id = p_payment_id;
  if not found or tx.user_id is null then return jsonb_build_object('linked', false); end if;
  for rv in select * from public.payment_reversals where gateway = p_gateway and payment_id = p_payment_id order by created_at, id loop
    raw := case when rv.kind = 'refund' and rv.status = 'processed' then rv.amount_paise when rv.kind = 'dispute' and rv.status = 'lost' then rv.amount_paise else 0 end;
    allowed := least(raw, greatest(tx.amount_paise - total, 0));
    if allowed is distinct from rv.counted_paise or (allowed < raw) is distinct from rv.over_capture then
      update public.payment_reversals set counted_paise = allowed, over_capture = (allowed < raw) where id = rv.id;
    end if;
    if allowed < raw then over := true; end if;
    total := total + allowed;
  end loop;
  full_rev := total >= tx.amount_paise and tx.amount_paise > 0;
  select * into per from public.payment_periods where gateway = p_gateway and payment_id = p_payment_id;
  prev_reversed := per.reversed_paise; prev_status := per.status;
  if found and per.legacy and prev_status = 'valid' and full_rev then before_chain := public.ccu_legacy_chain_end(tx.user_id); end if;
  update public.payment_transactions set refunded_paise = total, payment_status = case when full_rev then 'refunded' when total > 0 then 'partially_refunded' else 'captured' end where id = tx.id;
  update public.payment_periods set reversed_paise = total, reversal_status = case when full_rev then 'full' when total > 0 then 'partial' else 'none' end,
         status = case when full_rev then 'reversed' else 'valid' end, payment_status = case when full_rev then 'refunded' when total > 0 then 'partially_refunded' else 'captured' end
   where gateway = p_gateway and payment_id = p_payment_id;
  update public.payment_reversals set user_id = tx.user_id, applied_at = coalesce(applied_at, now()) where gateway = p_gateway and payment_id = p_payment_id;
  -- A verified reversal of a payment that existed BEFORE the migration lowers the preserved paid-through date by exactly what that payment contributed, and nothing else.
  if before_chain is not null then
    select * into fl from public.entitlement_floors where user_id = tx.user_id and voided_at is null for update;
    if found then
      after_chain := public.ccu_legacy_chain_end(tx.user_id);
      if after_chain is null then new_floor := least(fl.paid_through, now());
      elsif before_chain - after_chain > interval '3 days' then new_floor := fl.paid_through - (before_chain - after_chain);          -- a smaller difference is only the rounding between the old 30-day rule and calendar months: it never shortens an account
      else new_floor := fl.paid_through; end if;
      if new_floor < fl.paid_through then
        update public.entitlement_floors set paid_through = new_floor, adjusted_at = now(), adjust_note = left(coalesce(adjust_note || '; ', '') || 'lowered by the verified reversal of ' || p_payment_id, 500) where id = fl.id;
        perform public.ccu_audit(p_actor, 'floor_lowered_by_reversal', p_payment_id, jsonb_build_object('user_id', tx.user_id, 'from', fl.paid_through, 'to', new_floor));
        floor_note := jsonb_build_object('lowered', true, 'from', fl.paid_through, 'to', new_floor);
      end if;
    end if;
  end if;
  sync := public.ccu_sync_web(tx.user_id);
  if prev_reversed is distinct from total then
    perform public.ccu_audit(p_actor, 'reversal_applied', p_payment_id, jsonb_build_object('user_id', tx.user_id, 'reversed_paise', total, 'full', full_rev, 'reason', p_reason, 'over_capture', over));
  end if;
  return jsonb_build_object('linked', true, 'user_id', tx.user_id, 'reversed_paise', total, 'full', full_rev, 'partial', total > 0 and not full_rev, 'changed', prev_reversed is distinct from total, 'over_capture', over, 'floor', floor_note, 'sync', sync);
end $$;

/** A mandate was charged successfully: it becomes the one active mandate. Any other live mandate of the account is superseded and returned so the caller can cancel it with the provider. */
create or replace function public.ccu_mandate_charged(p_user uuid, p_ref text) returns jsonb language plpgsql set search_path = public as $$
declare m record; extra jsonb := '[]'::jsonb; o record;
begin
  select * into m from public.payment_mandates where gateway = 'razorpay' and provider_ref = p_ref;
  if not found then
    insert into public.payment_mandates (user_id, account_ref, provider_ref, status, activated_at, provider_status, source)
    values (p_user, p_user, p_ref, 'active', now(), 'active', 'adopted_on_charge') returning * into m;    -- a mandate that predates the mandate table: no consent record exists for it
    insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'adopted_on_charge', '{}'::jsonb);
    return jsonb_build_object('extra', extra);
  end if;
  if m.user_id is distinct from p_user then raise exception 'mandate_belongs_to_another_account'; end if;
  if m.status = 'abandoned' then                                                                                -- an authorisation that finished after we gave up waiting for it
    if exists (select 1 from public.payment_mandates where user_id = p_user and id <> m.id and status in ('authenticated','active','pending')) then
      update public.payment_mandates set status = 'superseded', last_event_at = now() where id = m.id;
      insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'charged_after_abandon_while_other_active', '{}'::jsonb);
      return jsonb_build_object('extra', jsonb_build_array(jsonb_build_object('ref', m.provider_ref, 'was_live', true)));      -- the person is charged once: this extra mandate is ended at the provider
    end if;
    for o in update public.payment_mandates set status = 'superseded', last_event_at = now() where user_id = p_user and id <> m.id and status in ('created','halted') returning id, provider_ref loop       -- an unpaid newer checkout gives way to the one that was paid
      extra := extra || jsonb_build_array(jsonb_build_object('ref', o.provider_ref, 'was_live', true));
      insert into public.payment_mandate_events (mandate_id, event, detail) values (o.id, 'superseded', jsonb_build_object('by', p_ref));
    end loop;
    update public.payment_mandates set status = 'created' where id = m.id;                                      -- no other live mandate: it is the one the person completed, so it carries on
    insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'revived_on_charge', '{}'::jsonb);
    m.status := 'created';
  end if;
  if m.status in ('created','authenticated','pending','halted','unverified') then
    for o in update public.payment_mandates set status = 'superseded', last_event_at = now() where user_id = p_user and id <> m.id and status in ('created','authenticated','active','pending','halted') returning id, provider_ref, status loop
      extra := extra || jsonb_build_array(jsonb_build_object('ref', o.provider_ref, 'was_live', true));
      insert into public.payment_mandate_events (mandate_id, event, detail) values (o.id, 'superseded', jsonb_build_object('by', p_ref));
    end loop;
    update public.payment_mandates set status = 'active', activated_at = coalesce(activated_at, now()), provider_status = 'active', reconcile_required = false, reconciled_at = now() where id = m.id;
    insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'activated_on_charge', '{}'::jsonb);
  else
    insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'charge_received_while_' || m.status, '{}'::jsonb);    -- a late renewal never reopens a cancelled mandate
    if m.status = 'superseded' then extra := jsonb_build_array(jsonb_build_object('ref', m.provider_ref, 'was_live', true)); end if;
  end if;
  return jsonb_build_object('extra', extra);
end $$;

/** THE payment function: claim the payment, record its period, update the subscription, audit. All or nothing. Safe to call any number of times. */
create or replace function public.ccu_settle_payment(
  p_user uuid, p_gateway text, p_payment_id text, p_order_ref text, p_amount int, p_method text, p_kind text,
  p_provider_start timestamptz default null, p_provider_end timestamptz default null, p_actor text default 'system', p_reason text default null)
returns jsonb language plpgsql set search_path = public as $$
declare tx record; cap timestamptz := now(); sync jsonb; mand jsonb := jsonb_build_object('extra','[]'::jsonb); recovered boolean := false; pr record; rev jsonb := null; plan_v int;
begin
  if p_gateway <> 'razorpay' then raise exception 'ccu: website payments only'; end if;
  if p_kind not in ('order','subscription','renewal') then raise exception 'ccu: bad payment kind'; end if;
  perform public.ccu_lock_user(p_user);
  select * into tx from public.payment_transactions where gateway = p_gateway and transaction_id = p_payment_id;
  if found then
    if tx.user_id is distinct from p_user then raise exception 'payment_belongs_to_another_account'; end if;
    select * into pr from public.payment_periods where gateway = p_gateway and payment_id = p_payment_id;
    if found and tx.applied_at is not null then                                  -- already applied: only a late provider period may still be attached
      if p_provider_start is not null and p_provider_end is not null and pr.provider_start is null then
        update public.payment_periods set provider_start = p_provider_start, provider_end = p_provider_end where id = pr.id;
        sync := public.ccu_sync_web(p_user);
        perform public.ccu_audit(p_actor, 'provider_period_attached', p_payment_id, jsonb_build_object('user_id', p_user));
        return jsonb_build_object('status', 'duplicate', 'attached_period', true, 'user_id', p_user, 'sync', sync);
      end if;
      return jsonb_build_object('status', 'duplicate', 'user_id', p_user);
    end if;
    recovered := true;                                                         -- recorded as captured but never applied (an older version of this code): apply it now
    cap := coalesce(tx.captured_at, tx.created_at);
  else
    if p_order_ref is not null and exists (select 1 from public.payment_transactions where gateway = p_gateway and order_id = p_order_ref and user_id is distinct from p_user) then
      raise exception 'order_belongs_to_another_account';
    end if;
    select * into tx from public.payment_transactions
     where gateway = p_gateway and order_id = p_order_ref and transaction_id is null and user_id = p_user and payment_status in ('created','pending','authorized','failed')
     order by created_at limit 1 for update;
    if found then
      update public.payment_transactions set transaction_id = p_payment_id, payment_status = 'captured', payment_method = p_method, amount_paise = p_amount, settlement_status = 'captured', failure_reason = null, captured_at = cap
       where id = tx.id returning * into tx;
    else
      insert into public.payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_method, payment_status, plan_id, purchase_reference, settlement_status, kind, captured_at)
      values (p_user, p_user, p_gateway, p_payment_id, p_order_ref, p_amount, p_method, 'captured', 'CCU_MONTHLY', p_order_ref, 'captured', case when p_kind = 'order' then 'order' else 'renewal' end, cap) returning * into tx;
    end if;
  end if;
  plan_v := tx.plan_version;
  insert into public.payment_periods (user_id, account_ref, gateway, payment_id, order_ref, tx_id, amount_paise, plan_version, captured_at, provider_start, provider_end, payment_status)
  values (p_user, p_user, p_gateway, p_payment_id, p_order_ref, tx.id, tx.amount_paise, plan_v, cap, p_provider_start, p_provider_end, 'captured')
  on conflict (gateway, payment_id) do nothing;
  if p_kind in ('subscription','renewal') and p_order_ref is not null then mand := public.ccu_mandate_charged(p_user, p_order_ref); end if;
  update public.payment_transactions set applied_at = now(), apply_error = null where id = tx.id;
  if exists (select 1 from public.payment_reversals where gateway = p_gateway and payment_id = p_payment_id) then      -- a reversal that arrived BEFORE this payment was recorded
    rev := public.ccu_recompute_payment(p_gateway, p_payment_id, p_actor, 'reversal_arrived_before_payment');
  end if;
  sync := public.ccu_sync_web(p_user);
  perform public.ccu_audit(p_actor, case when recovered then 'payment_recovered' else 'payment_captured' end, p_payment_id,
                           jsonb_build_object('user_id', p_user, 'amount_paise', tx.amount_paise, 'kind', p_kind, 'reason', p_reason, 'expiry', sync -> 'expiry'));
  return jsonb_build_object('status', case when recovered then 'recovered' else 'applied' end, 'user_id', p_user, 'sync', sync, 'extra_mandates', mand -> 'extra', 'reversal', rev);
end $$;

/** A refund or a lost dispute, deduplicated by the PROVIDER's refund / dispute id. Affects only the payment it belongs to. */
create or replace function public.ccu_record_reversal(
  p_gateway text, p_reversal_id text, p_kind text, p_payment_id text, p_amount int, p_status text, p_event_at timestamptz default null, p_actor text default 'gateway:razorpay', p_reason text default null)
returns jsonb language plpgsql set search_path = public as $$
declare tx record; rv record; counted int := 0; res jsonb; prev_counted int := 0; is_new boolean := false;
begin
  if p_kind not in ('refund','dispute') then raise exception 'ccu: bad reversal kind'; end if;
  select * into tx from public.payment_transactions where gateway = p_gateway and transaction_id = p_payment_id;
  if found and tx.user_id is not null then perform public.ccu_lock_user(tx.user_id); end if;
  select * into rv from public.payment_reversals where gateway = p_gateway and reversal_id = p_reversal_id for update;
  if found then prev_counted := rv.counted_paise; end if;
  if found and p_event_at is not null and rv.last_event_at is not null and p_event_at < rv.last_event_at then
    return jsonb_build_object('stale', true, 'changed', false);                                             -- an older event arriving late never undoes a newer one
  end if;
  if found and p_kind = 'dispute' and rv.status = 'lost' and p_status <> 'lost' then
    return jsonb_build_object('conflict', true, 'changed', false);                                          -- a lost dispute is final
  end if;
  counted := case when p_kind = 'refund' and p_status = 'processed' then greatest(p_amount, 0)
                  when p_kind = 'dispute' and p_status = 'lost' then greatest(p_amount, 0) else 0 end;
  if not found then
    insert into public.payment_reversals (gateway, reversal_id, kind, payment_id, user_id, amount_paise, status, counted_paise, last_event_at)
    values (p_gateway, p_reversal_id, p_kind, p_payment_id, tx.user_id, greatest(p_amount,0), p_status, counted, p_event_at) returning * into rv;
    is_new := true;
  else
    update public.payment_reversals set amount_paise = greatest(p_amount,0), status = p_status, counted_paise = counted, last_event_at = coalesce(p_event_at, last_event_at) where id = rv.id;
  end if;
  if tx.id is null then return jsonb_build_object('pending_payment', true, 'changed', false, 'new', is_new); end if;     -- applied when the payment is recorded
  res := public.ccu_recompute_payment(p_gateway, p_payment_id, p_actor, coalesce(p_reason, p_kind || ':' || p_reversal_id));
  return res || jsonb_build_object('new', is_new, 'changed', (res ->> 'changed')::boolean or (prev_counted is distinct from counted));
end $$;

/** One dispute event: history kept, current state updated, a LOST dispute reverses only the linked payment. Idempotent by event key. */
create or replace function public.ccu_record_dispute(
  p_gateway text, p_event_key text, p_event_type text, p_dispute_id text, p_payment_id text, p_amount int, p_currency text, p_amount_deducted int,
  p_status text, p_phase text, p_reason_code text, p_respond_by timestamptz, p_provider_created timestamptz, p_event_at timestamptz, p_actor text default 'gateway:razorpay')
returns jsonb language plpgsql set search_path = public as $$
declare tx record; d record; is_new boolean := false; conflict boolean := false; terminal text[] := array['won','lost','closed']; rev jsonb := null; alert boolean := false; stale boolean := false;
begin
  insert into public.payment_dispute_events (event_key, gateway, dispute_id, event_type, status, event_at) values (p_event_key, p_gateway, p_dispute_id, p_event_type, p_status, p_event_at) on conflict (event_key) do nothing;
  if not found then return jsonb_build_object('duplicate', true); end if;
  select * into tx from public.payment_transactions where gateway = p_gateway and transaction_id = p_payment_id;
  if tx.user_id is not null then perform public.ccu_lock_user(tx.user_id); end if;
  select * into d from public.payment_disputes where gateway = p_gateway and dispute_id = p_dispute_id for update;
  if not found then
    insert into public.payment_disputes (gateway, dispute_id, payment_id, user_id, account_ref, amount_paise, currency, amount_deducted_paise, status, phase, reason_code, respond_by, provider_created_at, last_event_at, linked)
    values (p_gateway, p_dispute_id, p_payment_id, tx.user_id, tx.account_ref, p_amount, p_currency, coalesce(p_amount_deducted,0), p_status, p_phase, p_reason_code, p_respond_by, p_provider_created, p_event_at, tx.id is not null) returning * into d;
    is_new := true; alert := true;
  else
    if d.status = any (terminal) and p_status = any (terminal) and d.status <> p_status then conflict := true; alert := true;
    elsif p_event_at is not null and d.last_event_at is not null and p_event_at < d.last_event_at then stale := true;
    else
      update public.payment_disputes set status = p_status, phase = coalesce(p_phase, phase), reason_code = coalesce(p_reason_code, reason_code), respond_by = coalesce(p_respond_by, respond_by),
             amount_deducted_paise = greatest(coalesce(p_amount_deducted,0), amount_deducted_paise), amount_paise = coalesce(p_amount, amount_paise), last_event_at = coalesce(p_event_at, last_event_at),
             user_id = coalesce(user_id, tx.user_id), account_ref = coalesce(account_ref, tx.account_ref), linked = d.linked or tx.id is not null where id = d.id returning * into d;
    end if;
    if conflict then update public.payment_disputes set conflict = true where id = d.id; end if;
  end if;
  if p_status = 'lost' and not conflict and not stale then
    rev := public.ccu_record_reversal(p_gateway, p_dispute_id, 'dispute', p_payment_id, coalesce(nullif(p_amount_deducted,0), p_amount, 0), 'lost', p_event_at, p_actor, 'dispute_lost');
    alert := true;
  end if;
  if p_event_type = 'payment.dispute.action_required' then alert := true; end if;
  update public.payment_dispute_events set outcome = case when conflict then 'conflict' when stale then 'stale' else 'recorded' end where event_key = p_event_key;
  perform public.ccu_audit(p_actor, 'dispute_event', p_dispute_id, jsonb_build_object('event', p_event_type, 'status', p_status, 'payment_id', p_payment_id, 'user_id', tx.user_id, 'linked', tx.id is not null, 'conflict', conflict));
  return jsonb_build_object('duplicate', false, 'alert', alert, 'new', is_new, 'conflict', conflict, 'stale', stale, 'linked', tx.id is not null, 'user_id', tx.user_id, 'status', d.status, 'reversal', rev);
end $$;

-- ---------------------------------------------------------------- checkout (duplicate-order and duplicate-mandate protection)
/** Phase 1 of creating a checkout: decides, atomically, whether to reuse an open order/mandate, refuse, or reserve a slot. The provider call happens after, outside the transaction. */
create or replace function public.ccu_begin_checkout(
  p_user uuid, p_mode text, p_amount int, p_plan_id text, p_plan_version int, p_terms_version text, p_consent_version text, p_consent_sha text)
returns jsonb language plpgsql set search_path = public as $$
declare t record; m record; cid uuid; stale jsonb := '[]'::jsonb; s record;
begin
  perform public.ccu_lock_user(p_user);
  if p_mode not in ('one_time','auto_renew') then raise exception 'ccu: bad mode'; end if;
  if exists (select 1 from public.payment_mandates where user_id = p_user and status in ('active','authenticated','pending')) then
    return jsonb_build_object('error', 'auto_renew_already_active');
  end if;
  if p_mode = 'auto_renew' and exists (select 1 from public.payment_mandates where user_id = p_user and status = 'unverified') then
    return jsonb_build_object('error', 'mandate_reconcile_required', 'refs', (select jsonb_agg(provider_ref) from public.payment_mandates where user_id = p_user and status = 'unverified'));   -- the caller reads the provider's status and tries again
  end if;
  if exists (select 1 from public.payment_transactions where user_id = p_user and gateway = 'razorpay' and payment_status in ('captured','partially_refunded') and captured_at > now() - interval '2 minutes') then
    return jsonb_build_object('error', 'recent_payment');                                                  -- measured from the CAPTURE time, not the order time
  end if;
  update public.payment_transactions set payment_status = 'failed', failure_reason = 'abandoned'
   where user_id = p_user and gateway = 'razorpay' and kind = 'order' and payment_status = 'created' and transaction_id is null and created_at < now() - interval '15 minutes';
  for s in update public.payment_mandates set status = 'abandoned', last_event_at = now() where user_id = p_user and status = 'created' and created_at < now() - interval '15 minutes' returning id, provider_ref loop
    stale := stale || jsonb_build_array(s.provider_ref);
    insert into public.payment_mandate_events (mandate_id, event, detail) values (s.id, 'abandoned', '{}'::jsonb);
  end loop;
  if p_mode = 'one_time' then
    select * into t from public.payment_transactions where user_id = p_user and gateway = 'razorpay' and kind = 'order' and payment_status = 'created' and transaction_id is null;
    if found then
      if t.order_id like 'pending:%' then return jsonb_build_object('error', 'checkout_in_progress'); end if;
      return jsonb_build_object('reuse', true, 'order_id', t.order_id, 'amount', t.amount_paise, 'stale_mandates', stale);
    end if;
    insert into public.payment_transactions (user_id, account_ref, gateway, order_id, amount_paise, payment_status, plan_id, purchase_reference, kind, plan_version)
    values (p_user, p_user, 'razorpay', 'pending:' || gen_random_uuid()::text, p_amount, 'created', p_plan_id, null, 'order', p_plan_version) returning * into t;
    return jsonb_build_object('create', true, 'checkout_id', t.id, 'stale_mandates', stale);
  end if;
  select * into m from public.payment_mandates where user_id = p_user and status = 'created';
  if found then
    if m.provider_ref like 'pending:%' then return jsonb_build_object('error', 'checkout_in_progress'); end if;
    return jsonb_build_object('reuse', true, 'subscription_id', m.provider_ref, 'amount', p_amount, 'stale_mandates', stale);
  end if;
  insert into public.auto_renew_consents (user_id, account_ref, plan_id, plan_version, terms_version, consent_version, consent_text_sha256) values (p_user, p_user, p_plan_id, p_plan_version, p_terms_version, p_consent_version, p_consent_sha) returning id into cid;
  insert into public.payment_mandates (user_id, account_ref, provider_ref, consent_id, plan_id, plan_version, status) values (p_user, p_user, 'pending:' || gen_random_uuid()::text, cid, p_plan_id, p_plan_version, 'created') returning * into m;
  insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'consent_recorded', jsonb_build_object('consent_id', cid, 'terms_version', p_terms_version, 'consent_version', p_consent_version));
  return jsonb_build_object('create', true, 'checkout_id', m.id, 'stale_mandates', stale);
end $$;

create or replace function public.ccu_attach_checkout(p_checkout_id uuid, p_mode text, p_provider_ref text) returns jsonb language plpgsql set search_path = public as $$
declare m record;
begin
  if p_mode = 'one_time' then
    update public.payment_transactions set order_id = p_provider_ref, purchase_reference = p_provider_ref where id = p_checkout_id and order_id like 'pending:%';
    if not found then raise exception 'ccu: checkout slot not found'; end if;
  else
    update public.payment_mandates set provider_ref = p_provider_ref where id = p_checkout_id and provider_ref like 'pending:%' returning * into m;
    if not found then raise exception 'ccu: checkout slot not found'; end if;
    update public.auto_renew_consents set provider_ref = p_provider_ref where id = m.consent_id;
    insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'provider_subscription_created', jsonb_build_object('ref', p_provider_ref));
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.ccu_fail_checkout(p_checkout_id uuid, p_mode text) returns jsonb language plpgsql set search_path = public as $$
begin
  if p_mode = 'one_time' then update public.payment_transactions set payment_status = 'failed', failure_reason = 'provider_error' where id = p_checkout_id and order_id like 'pending:%';
  else update public.payment_mandates set status = 'abandoned' where id = p_checkout_id and provider_ref like 'pending:%'; end if;
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------- mandates
create or replace function public.ccu_mandate_event(p_ref text, p_event text, p_provider_status text, p_event_at timestamptz, p_actor text default 'gateway:razorpay') returns jsonb language plpgsql set search_path = public as $$
declare m record; to_status text; sync jsonb; extra jsonb := '[]'::jsonb; o record;
begin
  select * into m from public.payment_mandates where gateway = 'razorpay' and provider_ref = p_ref for update;
  if not found then return jsonb_build_object('unknown', true); end if;
  if m.user_id is not null then perform public.ccu_lock_user(m.user_id); end if;
  if p_event_at is not null and m.last_event_at is not null and p_event_at < m.last_event_at and p_event not in ('cancelled','completed') then
    return jsonb_build_object('stale', true);
  end if;
  to_status := case p_event when 'authenticated' then 'authenticated' when 'activated' then 'active' when 'pending' then 'pending' when 'halted' then 'halted'
                            when 'cancelled' then 'cancelled' when 'completed' then 'completed' else null end;
  if to_status is null then return jsonb_build_object('ignored', true); end if;
  if m.status in ('cancelled','completed','superseded','abandoned') and to_status not in ('cancelled','completed') then       -- a cancelled mandate is never reopened by a later or reordered event
    insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'ignored_' || p_event || '_while_' || m.status, '{}'::jsonb);
    return jsonb_build_object('ignored', true, 'status', m.status);
  end if;
  if m.status = 'cancel_requested' and to_status in ('authenticated','active','pending','halted') then                            -- winding down: charges stop at the cycle end
    update public.payment_mandates set provider_status = p_provider_status, last_event_at = coalesce(p_event_at, last_event_at) where id = m.id;
    return jsonb_build_object('ignored', true, 'status', m.status);
  end if;
  if to_status = 'active' and m.user_id is not null then
    for o in update public.payment_mandates set status = 'superseded', last_event_at = now() where user_id = m.user_id and id <> m.id and status in ('created','authenticated','active','pending','halted') returning id, provider_ref loop
      extra := extra || jsonb_build_array(jsonb_build_object('ref', o.provider_ref, 'was_live', true));
      insert into public.payment_mandate_events (mandate_id, event, detail) values (o.id, 'superseded', jsonb_build_object('by', p_ref));
    end loop;
  end if;
  update public.payment_mandates set status = to_status, provider_status = p_provider_status, last_event_at = coalesce(p_event_at, last_event_at), reconcile_required = false, reconciled_at = now(),       -- ordering uses the PROVIDER's event times only, never our own clock
         activated_at = case when to_status = 'active' then coalesce(activated_at, now()) else activated_at end,
         cancelled_at = case when to_status in ('cancelled','completed') then coalesce(cancelled_at, now()) else cancelled_at end,
         provider_confirmed_at = case when to_status in ('cancelled','completed') then coalesce(provider_confirmed_at, now()) else provider_confirmed_at end
   where id = m.id;
  insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'provider_' || p_event, jsonb_build_object('provider_status', p_provider_status));
  if m.user_id is not null then sync := public.ccu_sync_web(m.user_id); end if;
  perform public.ccu_audit(p_actor, 'mandate_' || p_event, p_ref, jsonb_build_object('user_id', m.user_id));
  return jsonb_build_object('status', to_status, 'user_id', m.user_id, 'extra_mandates', extra, 'sync', sync);
end $$;

/** Which mandate would a "turn off auto-renewal" act on? */
create or replace function public.ccu_mandate_for_cancel(p_user uuid) returns jsonb language sql set search_path = public as $$
  select coalesce((select jsonb_build_object('ref', provider_ref, 'status', status) from public.payment_mandates
                    where user_id = p_user and status in ('active','authenticated','pending','halted','unverified') order by case when status = 'unverified' then 1 else 0 end, created_at desc limit 1), 'null'::jsonb)
$$;

/** The result of asking the provider to cancel. The mandate is only marked cancelled once the provider says so. */
create or replace function public.ccu_mandate_cancel_result(p_user uuid, p_ref text, p_ok boolean, p_provider_status text, p_error text, p_actor text default 'user') returns jsonb language plpgsql set search_path = public as $$
declare m record; to_status text; sync jsonb;
begin
  perform public.ccu_lock_user(p_user);
  select * into m from public.payment_mandates where gateway = 'razorpay' and provider_ref = p_ref and user_id = p_user for update;
  if not found then return jsonb_build_object('unknown', true); end if;
  if not p_ok then
    update public.payment_mandates set last_error = left(coalesce(p_error,'provider_error'), 200), cancel_requested_at = coalesce(cancel_requested_at, now()) where id = m.id;
    insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'cancel_failed', jsonb_build_object('error', left(coalesce(p_error,''), 200)));
    perform public.ccu_audit(p_actor, 'mandate_cancel_failed', p_ref, jsonb_build_object('user_id', p_user));
    return jsonb_build_object('ok', false, 'status', m.status);
  end if;
  to_status := case when p_provider_status in ('cancelled','completed','expired') then 'cancelled' else 'cancel_requested' end;
  if m.status in ('cancelled','completed') then to_status := m.status; end if;
  update public.payment_mandates set status = to_status, provider_status = p_provider_status, cancel_requested_at = coalesce(cancel_requested_at, now()), provider_confirmed_at = coalesce(provider_confirmed_at, now()),
         cancelled_at = case when to_status = 'cancelled' then coalesce(cancelled_at, now()) else cancelled_at end, last_error = null, last_event_at = now(),
         reconcile_required = false, reconciled_at = coalesce(reconciled_at, now()) where id = m.id;                                -- the provider answered about this very subscription: it is no longer unverified
  insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'cancel_confirmed_by_provider', jsonb_build_object('provider_status', p_provider_status, 'status', to_status));
  sync := public.ccu_sync_web(p_user);
  perform public.ccu_audit(p_actor, 'mandate_cancel_confirmed', p_ref, jsonb_build_object('user_id', p_user, 'status', to_status));
  return jsonb_build_object('ok', true, 'status', to_status, 'sync', sync);
end $$;

/** Mandates that were superseded or abandoned and have not yet been cancelled with the provider (cleanup list). */
create or replace function public.ccu_mandates_to_cleanup() returns jsonb language sql set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('ref', provider_ref, 'status', status, 'user_id', user_id)), '[]'::jsonb)
    from public.payment_mandates where status in ('superseded','abandoned') and provider_confirmed_at is null and provider_ref not like 'pending:%'
$$;
create or replace function public.ccu_mandate_cleanup_result(p_ref text, p_ok boolean, p_error text) returns jsonb language plpgsql set search_path = public as $$
declare m record;
begin
  select * into m from public.payment_mandates where gateway = 'razorpay' and provider_ref = p_ref for update;
  if not found then return jsonb_build_object('unknown', true); end if;
  if p_ok then update public.payment_mandates set provider_confirmed_at = now(), last_error = null where id = m.id;
  else update public.payment_mandates set last_error = left(coalesce(p_error,'provider_error'), 200) where id = m.id; end if;
  insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, case when p_ok then 'cleanup_confirmed' else 'cleanup_failed' end, jsonb_build_object('error', left(coalesce(p_error,''), 200)));
  return jsonb_build_object('ok', p_ok);
end $$;

-- ---------------------------------------------------------------- lookups the server needs (all server-side facts, never browser input)
create or replace function public.ccu_active_plan() returns jsonb language sql set search_path = public as $$
  select coalesce((select jsonb_build_object('plan_id', plan_id, 'version', version, 'price_paise', price_paise) from public.ccu_plan_versions where active order by version desc limit 1), 'null'::jsonb)
$$;

/** What amount must a payment for this order / subscription have? An order: what we asked for. A subscription: the price of the plan version it was created under, so a later price change never makes an existing subscriber's renewal fail. */
create or replace function public.ccu_expected_amount(p_ref text) returns jsonb language plpgsql set search_path = public as $$
declare t record; m record; v record;
begin
  select * into m from public.payment_mandates where gateway = 'razorpay' and provider_ref = p_ref;
  if found then
    select * into v from public.ccu_plan_versions where version = m.plan_version;
    if found then return jsonb_build_object('amount_paise', v.price_paise, 'plan_version', v.version, 'user_id', m.user_id, 'via', 'mandate'); end if;
  end if;
  select * into t from public.payment_transactions where gateway = 'razorpay' and order_id = p_ref order by created_at limit 1;
  if found then return jsonb_build_object('amount_paise', t.amount_paise, 'plan_version', t.plan_version, 'user_id', t.user_id, 'via', 'order'); end if;
  return jsonb_build_object('amount_paise', null);
end $$;

/** Who owns this payment? Our own records of the order, the subscription or an earlier payment: never a field the payer could set. */
create or replace function public.ccu_resolve_owner(p_ref text, p_payment_id text) returns jsonb language plpgsql set search_path = public as $$
declare u uuid;
begin
  if p_ref is not null then
    select user_id into u from public.payment_mandates where gateway = 'razorpay' and provider_ref = p_ref;
    if u is not null then return jsonb_build_object('user_id', u, 'via', 'mandate'); end if;
    select user_id into u from public.payment_transactions where gateway = 'razorpay' and order_id = p_ref and user_id is not null order by created_at limit 1;
    if u is not null then return jsonb_build_object('user_id', u, 'via', 'order'); end if;
  end if;
  if p_payment_id is not null then
    select user_id into u from public.payment_transactions where gateway = 'razorpay' and transaction_id = p_payment_id and user_id is not null;
    if u is not null then return jsonb_build_object('user_id', u, 'via', 'payment'); end if;
  end if;
  return jsonb_build_object('user_id', null);
end $$;

/** A failed attempt: only ever an UNPAID order row, and it frees the account's one open-order slot. Returns the owner so the person can be told. */
create or replace function public.ccu_payment_failed(p_order_ref text, p_reason text) returns jsonb language plpgsql set search_path = public as $$
declare t record;
begin
  update public.payment_transactions set payment_status = 'failed', failure_reason = left(coalesce(p_reason,''), 200)
   where gateway = 'razorpay' and order_id = p_order_ref and transaction_id is null and payment_status in ('created','pending','authorized') returning * into t;
  if not found then return jsonb_build_object('updated', false); end if;
  return jsonb_build_object('updated', true, 'user_id', t.user_id);
end $$;

-- ---------------------------------------------------------------- administration (called only by an administrator through the admin Edge Function)
create or replace function public.ccu_admin_recalc(p_user uuid, p_admin text, p_reason text) returns jsonb language plpgsql set search_path = public as $$
declare before_exp timestamptz; sync jsonb;
begin
  if p_admin is null or length(trim(p_admin)) < 3 then raise exception 'ccu: administrator identity required'; end if;
  if p_reason is null or length(trim(p_reason)) < 10 then raise exception 'ccu: a reason of at least 10 characters is required'; end if;
  perform public.ccu_lock_user(p_user);
  select expiry_date into before_exp from public.user_subscriptions where user_id = p_user and platform = 'web';
  sync := public.ccu_sync_web(p_user);
  perform public.ccu_audit(p_admin, 'admin_entitlement_recalculated', p_user::text, jsonb_build_object('user_id', p_user, 'reason', p_reason, 'before_expiry', before_exp, 'after', sync));
  return jsonb_build_object('user_id', p_user, 'before_expiry', before_exp, 'after', sync);
end $$;

create or replace function public.ccu_admin_inspect_payment(p_payment_id text, p_admin text) returns jsonb language plpgsql set search_path = public as $$
declare tx record; out jsonb;
begin
  select * into tx from public.payment_transactions where gateway = 'razorpay' and transaction_id = p_payment_id;
  if not found then return jsonb_build_object('found', false); end if;
  out := jsonb_build_object('found', true,
    'transaction', jsonb_build_object('id', tx.id, 'user_id', tx.user_id, 'order_id', tx.order_id, 'amount_paise', tx.amount_paise, 'status', tx.payment_status, 'refunded_paise', tx.refunded_paise, 'captured_at', tx.captured_at, 'applied_at', tx.applied_at, 'kind', tx.kind),
    'period', (select to_jsonb(p) - 'tx_id' from public.payment_periods p where p.gateway = 'razorpay' and p.payment_id = p_payment_id),
    'reversals', coalesce((select jsonb_agg(jsonb_build_object('reversal_id', reversal_id, 'kind', kind, 'status', status, 'amount_paise', amount_paise, 'counted_paise', counted_paise, 'applied_at', applied_at)) from public.payment_reversals where gateway = 'razorpay' and payment_id = p_payment_id), '[]'::jsonb),
    'disputes', coalesce((select jsonb_agg(jsonb_build_object('dispute_id', dispute_id, 'status', status, 'phase', phase, 'amount_paise', amount_paise, 'conflict', conflict)) from public.payment_disputes where gateway = 'razorpay' and payment_id = p_payment_id), '[]'::jsonb),
    'subscription', (select jsonb_build_object('status', subscription_status, 'expiry_date', expiry_date, 'mandate_status', mandate_status, 'auto_renew', auto_renew_status) from public.user_subscriptions where user_id = tx.user_id and platform = 'web'));
  perform public.ccu_audit(p_admin, 'admin_payment_inspected', p_payment_id, jsonb_build_object('user_id', tx.user_id));
  return out;
end $$;

/** Payments recorded as captured with no applied entitlement, and reversals still waiting for their payment. */
create or replace function public.ccu_unapplied() returns jsonb language sql set search_path = public as $$
  select jsonb_build_object(
    'payments', coalesce((select jsonb_agg(jsonb_build_object('payment_id', t.transaction_id, 'user_id', t.user_id, 'order_id', t.order_id, 'amount_paise', t.amount_paise, 'captured_at', t.captured_at))
                            from public.payment_transactions t where t.gateway = 'razorpay' and t.transaction_id is not null and t.payment_status in ('captured','partially_refunded','refunded')
                             and (t.applied_at is null or not exists (select 1 from public.payment_periods p where p.gateway = 'razorpay' and p.payment_id = t.transaction_id))), '[]'::jsonb),
    'reversals', coalesce((select jsonb_agg(jsonb_build_object('reversal_id', reversal_id, 'payment_id', payment_id, 'kind', kind, 'status', status)) from public.payment_reversals where applied_at is null and counted_paise > 0), '[]'::jsonb),
    'disputes_open', coalesce((select jsonb_agg(jsonb_build_object('dispute_id', dispute_id, 'payment_id', payment_id, 'status', status, 'linked', linked, 'conflict', conflict)) from public.payment_disputes where status not in ('won','lost','closed') or conflict or not linked), '[]'::jsonb))
$$;

/** Every mandate of the account that a "turn off auto-renewal" must deal with (a legacy account can have more than one unverified reference). */
create or replace function public.ccu_mandates_for_cancel(p_user uuid) returns jsonb language sql set search_path = public as $$
  select coalesce((select jsonb_agg(jsonb_build_object('ref', provider_ref, 'status', status) order by created_at desc) from public.payment_mandates
                    where user_id = p_user and status in ('active','authenticated','pending','halted','unverified') and provider_ref not like 'pending:%'), '[]'::jsonb)
$$;

/** Mandates whose status came from the old records and still has to be read from the provider (read-only at the provider). */
create or replace function public.ccu_mandates_to_reconcile(p_limit int default 25, p_user uuid default null) returns jsonb language sql set search_path = public as $$
  select coalesce((select jsonb_agg(jsonb_build_object('ref', provider_ref, 'user_id', user_id, 'status', status, 'evidence', evidence) order by created_at) from (
           select provider_ref, user_id, status, evidence, created_at from public.payment_mandates
            where reconcile_required and provider_ref not like 'pending:%' and (p_user is null or user_id = p_user) order by created_at limit greatest(p_limit, 1)) x), '[]'::jsonb)
$$;

/** The provider's own current status of a legacy mandate was read: record it. The provider is never modified by this. */
create or replace function public.ccu_mandate_reconciled(p_ref text, p_provider_status text, p_found boolean, p_actor text) returns jsonb language plpgsql set search_path = public as $$
declare m record; to_status text; sync jsonb; clash boolean := false;
begin
  select * into m from public.payment_mandates where gateway = 'razorpay' and provider_ref = p_ref for update;
  if not found then return jsonb_build_object('unknown', true); end if;
  if m.user_id is not null then perform public.ccu_lock_user(m.user_id); end if;
  if not p_found then                                                                                      -- the provider says it has no such subscription: that is NOT proof that nothing can bill it
    update public.payment_mandates set provider_status = 'not_found', last_error = 'not_found_at_provider', reconcile_required = true where id = m.id;                                -- (a wrong API key or the wrong test/live mode looks the same)
    insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'provider_not_found', jsonb_build_object('was', m.status));
    perform public.ccu_audit(p_actor, 'mandate_not_found_at_provider', p_ref, jsonb_build_object('user_id', m.user_id, 'status', m.status));
    return jsonb_build_object('not_found', true, 'status', m.status);                                         -- stays as it was: an administrator decides (ccu_mandate_admin_record)
  end if;
  to_status := case when not p_found then 'cancelled'
                    else case p_provider_status when 'active' then 'active' when 'authenticated' then 'authenticated' when 'pending' then 'pending' when 'halted' then 'halted'
                                                when 'cancelled' then 'cancelled' when 'completed' then 'completed' when 'expired' then 'completed' when 'created' then 'abandoned' else null end end;
  if to_status is null then
    update public.payment_mandates set last_error = left('unrecognised provider status: ' || coalesce(p_provider_status, ''), 200) where id = m.id;
    return jsonb_build_object('unrecognised', true, 'status', m.status);
  end if;
  if to_status in ('created','authenticated','active','pending') and m.user_id is not null
     and exists (select 1 from public.payment_mandates where user_id = m.user_id and id <> m.id and status in ('created','authenticated','active','pending')) then
    clash := true;                                                                                         -- two live references for one account: left for the administrator, nothing is guessed
    update public.payment_mandates set provider_status = p_provider_status, last_error = 'another_open_mandate' where id = m.id;
    insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'reconcile_conflict', jsonb_build_object('provider_status', p_provider_status));
    return jsonb_build_object('conflict', true, 'status', m.status);
  end if;
  update public.payment_mandates set status = case when m.status = 'cancel_requested' and to_status in ('active','pending','authenticated') then m.status else to_status end,
         provider_status = case when p_found then p_provider_status else 'not_found' end, reconcile_required = false, reconciled_at = now(), last_error = null,
         cancelled_at = case when to_status in ('cancelled','completed') then coalesce(cancelled_at, now()) else cancelled_at end,
         activated_at = case when to_status = 'active' then coalesce(activated_at, now()) else activated_at end where id = m.id;
  insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'reconciled', jsonb_build_object('provider_status', p_provider_status, 'found', p_found, 'was', m.status, 'now', to_status));
  if m.user_id is not null then sync := public.ccu_sync_web(m.user_id); end if;
  perform public.ccu_audit(p_actor, 'mandate_reconciled', p_ref, jsonb_build_object('user_id', m.user_id, 'was', m.status, 'now', to_status, 'provider_status', p_provider_status, 'found', p_found));
  return jsonb_build_object('status', to_status, 'was', m.status, 'user_id', m.user_id, 'sync', sync);
end $$;

/**
 * An administrator's action on ONE migrated (or otherwise unverified) mandate. The provider was asked by the caller; this records who asked, why, when, and what the provider answered.
 *   verify            p_outcome: verified (p_provider_status = what the provider reported) | not_found | unavailable   -> verified applies the provider's own status; not_found is recorded as such (never "cancelled"); unavailable changes nothing
 *   cancel            p_outcome: cancelled (the provider confirmed) | anything else = the provider did not confirm: the mandate stays open
 *   resolve_not_found only after the provider itself answered "not found": the administrator then closes the mandate in writing
 * Nothing here can mark a mandate active without the provider having said so.
 */
create or replace function public.ccu_mandate_admin_record(p_ref text, p_admin text, p_reason text, p_action text, p_outcome text, p_provider_status text, p_http int, p_response jsonb)
returns jsonb language plpgsql set search_path = public as $$
declare m record; res jsonb; sync jsonb;
begin
  if p_admin is null or length(trim(p_admin)) < 3 then raise exception 'ccu: administrator identity required'; end if;
  if p_reason is null or length(trim(p_reason)) < 10 then raise exception 'ccu: a reason of at least 10 characters is required'; end if;
  if p_action not in ('verify','cancel','resolve_not_found') then raise exception 'ccu: unknown mandate action'; end if;
  select * into m from public.payment_mandates where gateway = 'razorpay' and provider_ref = p_ref for update;
  if not found then return jsonb_build_object('unknown', true); end if;
  if m.user_id is not null then perform public.ccu_lock_user(m.user_id); end if;
  insert into public.payment_mandate_events (mandate_id, event, detail)
  values (m.id, 'admin_' || p_action, jsonb_build_object('admin', p_admin, 'reason', left(p_reason, 300), 'outcome', p_outcome, 'provider_status', p_provider_status, 'http_status', p_http, 'provider_response', coalesce(p_response, '{}'::jsonb), 'was', m.status));
  if p_action = 'verify' then
    if p_outcome = 'verified' then res := public.ccu_mandate_reconciled(p_ref, p_provider_status, true, p_admin);
    elsif p_outcome = 'not_found' then res := public.ccu_mandate_reconciled(p_ref, null, false, p_admin);
    else
      update public.payment_mandates set last_error = 'provider_unavailable', reconcile_required = true where id = m.id;
      res := jsonb_build_object('unavailable', true, 'status', m.status);
    end if;
  elsif p_action = 'cancel' then
    if m.user_id is null then return jsonb_build_object('error', 'mandate_has_no_account'); end if;
    res := public.ccu_mandate_cancel_result(m.user_id, p_ref, p_outcome = 'cancelled', p_provider_status, case when p_outcome = 'cancelled' then null else coalesce(p_outcome, 'cancel_not_confirmed') end, p_admin);
  else
    if m.provider_status is distinct from 'not_found' then return jsonb_build_object('error', 'provider_has_not_said_not_found'); end if;                    -- never closed on an assumption
    update public.payment_mandates set status = 'cancelled', cancelled_at = coalesce(cancelled_at, now()), reconcile_required = false, reconciled_at = now(), last_error = null where id = m.id;
    insert into public.payment_mandate_events (mandate_id, event, detail) values (m.id, 'closed_by_admin_after_not_found', jsonb_build_object('admin', p_admin));
    if m.user_id is not null then sync := public.ccu_sync_web(m.user_id); end if;
    res := jsonb_build_object('status', 'cancelled', 'sync', sync);
  end if;
  perform public.ccu_audit(p_admin, 'admin_mandate_' || p_action, p_ref, jsonb_build_object('user_id', m.user_id, 'reason', p_reason, 'outcome', p_outcome, 'provider_status', p_provider_status, 'http_status', p_http, 'was', m.status, 'result', res));
  return res || jsonb_build_object('ref', p_ref);
end $$;

/** The administrators' list of mandates whose state is not yet confirmed by the provider (migrated from old records, not found, or unreadable). Nothing is hidden: every one is here until it is verified or closed. */
create or replace function public.ccu_mandate_report() returns jsonb language sql set search_path = public as $$
  select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at), '[]'::jsonb) from (
    select m.provider_ref as ref, m.user_id, (select u.email from auth.users u where u.id = m.user_id) as email, m.status as local_status, m.evidence, m.source, m.provider_status, m.reconciled_at, m.last_error, m.created_at,
           case when m.provider_status = 'not_found' then 'not_found_at_provider' when m.last_error = 'provider_unavailable' then 'provider_unavailable' when m.last_error is not null then 'needs_review'
                when m.provider_status is null then 'not_verified' else 'needs_review' end as verification,
           (select jsonb_build_object('admin', e.detail ->> 'admin', 'action', e.event, 'outcome', e.detail ->> 'outcome', 'at', e.at) from public.payment_mandate_events e where e.mandate_id = m.id and e.event like 'admin\_%' order by e.at desc, e.id desc limit 1) as last_admin_action
      from public.payment_mandates m where m.reconcile_required and m.provider_ref not like 'pending:%'
  ) r
$$;

/** Recent administrator actions, for the audit trail on the admin page. */
create or replace function public.ccu_audit_recent(p_limit int default 50) returns jsonb language sql set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('at', a.at, 'actor', a.actor, 'action', a.action, 'target', a.target, 'reason', a.detail ->> 'reason', 'outcome', coalesce(a.detail ->> 'outcome', a.detail ->> 'result')) order by a.at desc, a.id desc), '[]'::jsonb)
    from (select * from public.access_audit_log where action like 'admin\_%' or action = 'config_set' or (detail ? 'reason' and actor like '%@%') order by at desc, id desc limit least(greatest(p_limit, 1), 200)) a
$$;

/** An administrator's written decision to stop preserving an account's pre-migration paid-through date (for example: every payment behind it was refunded). The account is then recalculated from the ledger. */
create or replace function public.ccu_admin_void_floor(p_user uuid, p_admin text, p_reason text) returns jsonb language plpgsql set search_path = public as $$
declare fl record; before_exp timestamptz; sync jsonb;
begin
  if p_admin is null or length(trim(p_admin)) < 3 then raise exception 'ccu: administrator identity required'; end if;
  if p_reason is null or length(trim(p_reason)) < 10 then raise exception 'ccu: a reason of at least 10 characters is required'; end if;
  perform public.ccu_lock_user(p_user);
  select * into fl from public.entitlement_floors where user_id = p_user and voided_at is null for update;
  if not found then return jsonb_build_object('no_floor', true); end if;
  select expiry_date into before_exp from public.user_subscriptions where user_id = p_user and platform = 'web';
  update public.entitlement_floors set voided_at = now(), voided_reason = left(p_admin || ': ' || p_reason, 500) where id = fl.id;
  sync := public.ccu_sync_web(p_user);
  perform public.ccu_audit(p_admin, 'admin_floor_voided', p_user::text, jsonb_build_object('user_id', p_user, 'reason', p_reason, 'floor', fl.paid_through, 'before_expiry', before_exp, 'after', sync));
  return jsonb_build_object('user_id', p_user, 'floor', fl.paid_through, 'before_expiry', before_exp, 'after', sync);
end $$;

-- ---------------------------------------------------------------- who may call these: the server key only
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('ccu_audit','ccu_lock_user','ccu_replay_web','ccu_sync_web','ccu_recompute_payment','ccu_mandate_charged','ccu_settle_payment','ccu_record_reversal','ccu_record_dispute',
              'ccu_begin_checkout','ccu_attach_checkout','ccu_fail_checkout','ccu_mandate_event','ccu_mandate_for_cancel','ccu_mandate_cancel_result','ccu_mandates_to_cleanup','ccu_mandate_cleanup_result',
              'ccu_admin_recalc','ccu_mandate_admin_record','ccu_mandate_report','ccu_audit_recent','ccu_admin_inspect_payment','ccu_unapplied','ccu_legacy_chain_end','ccu_mandates_for_cancel','ccu_mandates_to_reconcile','ccu_mandate_reconciled','ccu_admin_void_floor','ccu_reversal_invariant','ccu_active_plan','ccu_expected_amount','ccu_resolve_owner','ccu_payment_failed') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
end $$;

-- ================================================================ 7. backfill: payments that already exist enter the ledger; existing paid time, grace and auto-renewal state are carried over
-- 7a. payments (the capture time and its provenance were fixed in section 1: nothing here reads a live updated_at)
insert into public.payment_periods (user_id, account_ref, gateway, payment_id, order_ref, tx_id, amount_paise, plan_version, captured_at, captured_at_basis, captured_at_estimated, legacy, payment_status, status, reversal_status, reversed_paise)
select t.user_id, t.account_ref, 'razorpay', t.transaction_id, t.order_id, t.id, t.amount_paise, t.plan_version, t.captured_at, t.captured_at_basis, t.captured_at_estimated, true, t.payment_status,
       case when t.payment_status = 'refunded' then 'reversed' else 'valid' end,
       case when t.payment_status = 'refunded' then 'full' when t.payment_status = 'partially_refunded' then 'partial' else 'none' end, t.refunded_paise
  from public.payment_transactions t
 where t.gateway = 'razorpay' and t.transaction_id is not null and t.user_id is not null and t.captured_at is not null and t.payment_status in ('captured','partially_refunded','refunded')
on conflict (gateway, payment_id) do nothing;
update public.payment_transactions t set applied_at = coalesce(t.applied_at, now()) where t.gateway = 'razorpay' and t.transaction_id is not null and exists (select 1 from public.payment_periods p where p.gateway = 'razorpay' and p.payment_id = t.transaction_id);

-- 7b. entitlement floors: every account that HAD a website subscription row keeps the paid-through date it had (operator adjustments included).
--     A row that was refunded or revoked keeps only what it already had (never more than the migration time). A running legacy grace period is carried over as it was.
insert into public.entitlement_floors (user_id, account_ref, paid_through, grace_until, source, reason)
select sn.user_id, (sn.row_data ->> 'account_ref')::uuid,
       case when sn.row_data ->> 'subscription_status' in ('refunded','revoked') then least((sn.row_data ->> 'expiry_date')::timestamptz, (select at from public.ccu_migration_meta where key = 'payment_integrity_first_run'))
            else (sn.row_data ->> 'expiry_date')::timestamptz end,
       case when sn.row_data ->> 'subscription_status' = 'in_grace' and (sn.row_data ->> 'grace_until')::timestamptz > (select at from public.ccu_migration_meta where key = 'payment_integrity_first_run')
            then (sn.row_data ->> 'grace_until')::timestamptz end,
       'legacy_expiry', 'paid-through date that existed before the payment-integrity migration'
  from public.ccu_legacy_subscription_snapshot sn
 where sn.platform = 'web' and sn.user_id is not null and sn.row_data ->> 'expiry_date' is not null
   and exists (select 1 from auth.users u where u.id = sn.user_id)
   and not exists (select 1 from public.entitlement_floors f where f.user_id = sn.user_id);

-- 7c. auto-renewal mandates. The old schema kept the provider subscription id on the website subscription row (and on each renewal payment) but there was no mandate record.
--     Nothing here calls the provider and nothing is invented: the status is what the old row recorded, and anything that could still be charging is marked reconcile_required.
insert into public.payment_mandates (user_id, account_ref, gateway, provider_ref, plan_id, status, provider_status, activated_at, cancelled_at, last_event_at, reconcile_required, evidence, source, created_at)
select sn.user_id, (sn.row_data ->> 'account_ref')::uuid, 'razorpay', sn.row_data ->> 'purchase_reference', 'CCU_MONTHLY',
       case sn.row_data ->> 'mandate_status' when 'active' then 'active' when 'pending' then 'pending' when 'halted' then 'halted' when 'cancelled' then 'cancelled' else 'unverified' end,
       case sn.row_data ->> 'mandate_status' when 'none' then null else sn.row_data ->> 'mandate_status' end,
       null,
       case when sn.row_data ->> 'mandate_status' = 'cancelled' then coalesce((sn.row_data ->> 'last_event_at')::timestamptz, (sn.row_data ->> 'updated_at')::timestamptz) end,
       null,
       (sn.row_data ->> 'mandate_status') is distinct from 'cancelled',
       case when sn.row_data ->> 'mandate_status' in ('active','pending','halted','cancelled') then 'legacy_row_' || (sn.row_data ->> 'mandate_status')
            when (sn.row_data ->> 'auto_renew_status')::boolean then 'legacy_row_auto_renew_flag'
            else 'legacy_row_' || coalesce(sn.row_data ->> 'mandate_status', 'none') end,
       'legacy_backfill', coalesce((sn.row_data ->> 'created_at')::timestamptz, now())
  from public.ccu_legacy_subscription_snapshot sn
 where sn.platform = 'web' and sn.user_id is not null and sn.row_data ->> 'purchase_reference' ~ '^sub_[A-Za-z0-9]{6,40}$'
   and exists (select 1 from auth.users u where u.id = sn.user_id)
on conflict do nothing;
-- ... and every other subscription id that appears on a charged renewal payment (a customer can have had more than one)
insert into public.payment_mandates (user_id, account_ref, gateway, provider_ref, plan_id, status, reconcile_required, evidence, source, created_at)
select x.user_id, x.user_id, 'razorpay', x.ref, 'CCU_MONTHLY', 'unverified', true,
       case when x.last_charge >= (select at from public.ccu_migration_meta where key = 'payment_integrity_first_run') - interval '62 days' then 'recent_renewal' else 'renewal_history_only' end,
       'legacy_backfill', x.first_seen
  from (select s.user_id, s.order_id as ref, max(coalesce(t.captured_at, s.created_at)) as last_charge, min(s.created_at) as first_seen
          from public.ccu_legacy_payment_snapshot s join public.payment_transactions t on t.id = s.payment_tx_id
         where s.gateway = 'razorpay' and s.user_id is not null and s.transaction_id is not null and s.order_id ~ '^sub_[A-Za-z0-9]{6,40}$' and s.payment_status in ('captured','partially_refunded','refunded')
           and exists (select 1 from auth.users u where u.id = s.user_id)
         group by s.user_id, s.order_id) x
 where not exists (select 1 from public.payment_mandates m where m.gateway = 'razorpay' and m.provider_ref = x.ref)
on conflict do nothing;
insert into public.payment_mandate_events (mandate_id, event, detail)
select m.id, 'legacy_backfill', jsonb_build_object('status', m.status, 'evidence', m.evidence, 'reconcile_required', m.reconcile_required)
  from public.payment_mandates m where m.source = 'legacy_backfill' and not exists (select 1 from public.payment_mandate_events e where e.mandate_id = m.id and e.event = 'legacy_backfill');

-- 7d. rebuild every website subscription that has payments (floors keep what the account already had), then note what the ledger alone would have computed
do $$ declare u uuid; begin
  for u in select distinct user_id from public.payment_periods where user_id is not null loop perform public.ccu_sync_web(u); end loop;
end $$;
update public.entitlement_floors f set computed_through = (select max(p.period_end) from public.payment_periods p where p.user_id = f.user_id and p.legacy and p.status = 'valid') where f.computed_through is null and f.voided_at is null;

-- ================================================================ 8. the migration report (read-only): what changed for whom, measured against the snapshot taken before anything was touched
create or replace view public.ccu_migration_report with (security_invoker = true) as
with old as (select sn.user_id, (sn.row_data ->> 'expiry_date')::timestamptz as exp, sn.row_data ->> 'subscription_status' as st, (sn.row_data ->> 'grace_until')::timestamptz as gr from public.ccu_legacy_subscription_snapshot sn where sn.platform = 'web' and sn.user_id is not null),
     cur as (select s.user_id, s.expiry_date as exp, s.subscription_status as st, s.grace_until as gr from public.user_subscriptions s where s.platform = 'web' and s.user_id is not null)
select c.user_id, 'extended'::text as category, o.exp as old_expiry, c.exp as new_expiry, case when o.user_id is null then 'no website row before: payments that were never applied now give access' else 'paid-through date is later than before' end as detail
  from cur c left join old o on o.user_id = c.user_id where c.exp is not null and (o.exp is null or c.exp > o.exp)
union all
select c.user_id, 'shortened', o.exp, c.exp, 'paid-through date is EARLIER than before: needs a documented reason' from cur c join old o on o.user_id = c.user_id where o.exp is not null and (c.exp is null or c.exp < o.exp)
union all
select c.user_id, 'unchanged', o.exp, c.exp, 'paid-through date kept' from cur c join old o on o.user_id = c.user_id where o.exp is not null and c.exp = o.exp
union all
select p.user_id, 'estimated_period', null::timestamptz, null::timestamptz, count(*) || ' historical payment(s) have an ESTIMATED capture time (' || string_agg(distinct p.captured_at_basis, ', ') || ')'
  from public.payment_periods p where p.legacy and p.captured_at_estimated and p.user_id is not null group by p.user_id
union all
select m.user_id, 'mandate_requires_reconciliation', null, null, m.provider_ref || ' status=' || m.status || ' evidence=' || coalesce(m.evidence, '-') from public.payment_mandates m where m.reconcile_required and m.user_id is not null
union all
select c.user_id, 'legacy_grace_preserved', o.exp, c.exp, 'grace until ' || o.gr::text from cur c join old o on o.user_id = c.user_id where o.gr is not null and c.gr = o.gr
union all
select f.user_id, 'shortening_proposed_needs_review', f.paid_through, null, 'every payment behind this paid-through date was refunded; access kept until an administrator decides (ccu_admin_void_floor)'
  from public.entitlement_floors f where f.voided_at is null and f.user_id is not null
   and exists (select 1 from public.payment_periods p where p.user_id = f.user_id and p.legacy and p.status = 'reversed') and not exists (select 1 from public.payment_periods p where p.user_id = f.user_id and p.legacy and p.status = 'valid')
union all
select f.user_id, 'ledger_would_be_later_not_applied', f.paid_through, f.computed_through, 'the preserved date was kept; the ledger of the (partly estimated) payments alone would end later' from public.entitlement_floors f where f.voided_at is null and f.computed_through > f.paid_through
union all
select sn.user_id, 'duplicate_mandate_reference', null, null, (sn.row_data ->> 'purchase_reference') || ' is already recorded for another account' from public.ccu_legacy_subscription_snapshot sn
  where sn.platform = 'web' and sn.row_data ->> 'purchase_reference' ~ '^sub_' and exists (select 1 from public.payment_mandates m where m.provider_ref = sn.row_data ->> 'purchase_reference' and m.user_id is distinct from sn.user_id)
union all
select s.user_id, 'duplicate_mandate_reference', null, null, s.order_id || ' appears on this account''s payments but its mandate belongs to another account' from public.ccu_legacy_payment_snapshot s
  where s.gateway = 'razorpay' and s.user_id is not null and s.order_id ~ '^sub_[A-Za-z0-9]{6,40}$' and s.transaction_id is not null
    and exists (select 1 from public.payment_mandates m where m.provider_ref = s.order_id and m.user_id is distinct from s.user_id)
  group by s.user_id, s.order_id;
revoke all on public.ccu_migration_report from anon, authenticated;

-- ================================================================ 9. native billing (Google Play and App Store)
-- The stores decide when a month starts and ends and what it costs: nothing here applies the website's calendar-month rule or the website's price.
-- Each store ORDER (Google order id, Apple transaction id) is one row with the store's own expiry for it and the store's own price and currency (null = the store did not report one).
-- A refund / void / revocation affects only its own order. The subscription row's expiry follows the store, and falls back to the latest still-valid order if one order is reversed.
create table if not exists public.store_periods (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid references auth.users(id) on delete set null,
  account_ref   uuid not null,
  platform      text not null check (platform in ('google_play','apple')),
  purchase_ref  text not null,                              -- Google purchase token / Apple originalTransactionId
  order_id      text not null,                              -- Google order id / Apple transactionId
  purchased_at  timestamptz,                                -- when the store says this order was purchased or renewed
  period_end    timestamptz not null,                       -- the store's own expiry for this order
  price_micros  bigint,                                     -- the store's reported price, millionths of a currency unit (null = not reported)
  currency      text,
  status        text not null default 'valid' check (status in ('valid','reversed')),
  reversed_at   timestamptz,
  reversal_kind text check (reversal_kind in ('refund','revoke','void')),
  restored_at   timestamptz,                                -- when a refund of this order was itself reversed (an older reversal event can then never undo it)
  created_at    timestamptz not null default now(),
  unique (platform, order_id)
);
create index if not exists store_periods_user_idx on public.store_periods (user_id, platform, status);
alter table public.store_periods add column if not exists restored_at timestamptz;
-- Where the price came from, and whether it still has to be confirmed. price_source: 'google_order' (orders.get total: the amount actually paid, with discounts and tax), 'apple_transaction' (the signed transaction's price),
-- 'unverified' (the store API did not give a verified amount: price_micros stays null and the order is flagged for reconciliation; a price is NEVER taken from a plan's list price or from the website).
alter table public.store_periods add column if not exists price_source text check (price_source in ('google_order','apple_transaction','unverified'));
alter table public.store_periods add column if not exists reconcile_required boolean not null default false;
alter table public.store_periods add column if not exists reconcile_reason text;
alter table public.store_periods add column if not exists reconciled_at timestamptz;
alter table public.store_periods add column if not exists product_id text;
alter table public.store_periods add column if not exists base_plan_id text;
-- The environment of the order, as the STORE's signed / API data says (never a client value): Production, Sandbox (Apple), Test (Google license tester), Unverified (could not be established).
-- It is set once. The only change ever allowed is Unverified -> a classified value (reconciliation); see ccu_env_immutable below. Rows from before this column existed are Unverified.
alter table public.store_periods add column if not exists environment text not null default 'Unverified' check (environment in ('Production','Sandbox','Test','Unverified'));
alter table public.store_periods enable row level security;
drop policy if exists store_periods_read_own on public.store_periods;
create policy store_periods_read_own on public.store_periods for select to authenticated using (auth.uid() = user_id);
revoke all on public.store_periods from anon;
revoke insert, update, delete, truncate, references, trigger on public.store_periods from authenticated;
grant select on public.store_periods to authenticated;

-- ================================================================ 9a. store environment isolation (Apple Sandbox, Google license-tester purchases)
-- A DATABASE is either a production database or a staging database. Production accepts Production store orders only; staging accepts Sandbox (Apple) and Test (Google) only.
-- The mode lives in this table. It defaults to production, is readable only with the server key and is changed only with SQL: no Edge Function, browser or admin API writes it.
create table if not exists public.ccu_deployment (
  id         boolean primary key default true check (id),
  store_mode text not null default 'production' check (store_mode in ('production','staging')),
  updated_at timestamptz not null default now()
);
insert into public.ccu_deployment (id) values (true) on conflict do nothing;
alter table public.ccu_deployment enable row level security;
revoke all on public.ccu_deployment from anon, authenticated;

create or replace function public.ccu_store_mode() returns text language sql stable set search_path = public as $$
  select coalesce((select store_mode from public.ccu_deployment where id), 'production')            -- a missing row means production: the strict one
$$;
/** Which store environments may be RECORDED and may grant in this database. Unverified never grants. */
create or replace function public.ccu_store_env_allowed(p_env text) returns boolean language sql stable set search_path = public as $$
  select case when p_env is null or p_env = 'Unverified' then false
              when public.ccu_store_mode() = 'staging' then p_env in ('Sandbox','Test')
              else p_env = 'Production' end
$$;
/** The environments whose subscriptions count as paid access when entitlement is calculated. Staging also counts Production-classified rows: they are website payments made with the payment provider's test keys. */
create or replace function public.ccu_entitlement_envs() returns text[] language sql stable set search_path = public as $$
  select case when public.ccu_store_mode() = 'staging' then array['Production','Sandbox','Test'] else array['Production'] end
$$;

alter table public.payment_transactions add column if not exists environment text not null default 'Production' check (environment in ('Production','Sandbox','Test','Unverified'));
alter table public.user_subscriptions   add column if not exists environment text not null default 'Production' check (environment in ('Production','Sandbox','Test','Unverified'));
create index if not exists payment_transactions_env_idx on public.payment_transactions (environment) where environment <> 'Production';

/** An environment is set once. The only change allowed is Unverified -> a classified value (reconciliation). Applies to every writer, the service key included. */
create or replace function public.ccu_env_immutable() returns trigger language plpgsql set search_path = public as $$
begin
  if new.environment is distinct from old.environment and old.environment <> 'Unverified' then
    raise exception 'ccu: a transaction environment can never be changed (% -> %)', old.environment, new.environment using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists store_periods_env_immutable on public.store_periods;
create trigger store_periods_env_immutable before update of environment on public.store_periods for each row execute function public.ccu_env_immutable();
drop trigger if exists payment_transactions_env_immutable on public.payment_transactions;
create trigger payment_transactions_env_immutable before update of environment on public.payment_transactions for each row execute function public.ccu_env_immutable();
drop trigger if exists user_subscriptions_env_immutable on public.user_subscriptions;
create trigger user_subscriptions_env_immutable before update of environment on public.user_subscriptions for each row execute function public.ccu_env_immutable();

-- Store orders refused because their environment is not allowed here, or because it contradicts what was recorded: for the administrators. No access was granted and no revenue recorded for any of them.
create table if not exists public.store_env_rejections (
  id           uuid primary key default gen_random_uuid(),
  platform     text not null,
  order_id     text,
  purchase_ref text,
  user_id      uuid,
  environment  text not null,
  reason       text not null,
  created_at   timestamptz not null default now()
);
alter table public.store_env_rejections enable row level security;
revoke all on public.store_env_rejections from anon, authenticated;

-- ================================================================ 9b. one active claim per notification (webhook idempotency)
-- payment_events.event_key is unique. A delivery CLAIMS its key before any business logic runs: 'claimed' (this delivery processes it), 'duplicate' (already processed: nothing to do),
-- 'in_flight' (another delivery is processing it right now: this one must be retried later, never processed in parallel). A key whose processing FAILED, or whose claim went stale (the worker died), can be claimed again.
alter table public.payment_events add column if not exists claimed_at timestamptz;
create or replace function public.ccu_event_claim(p_key text, p_gateway text, p_type text, p_stale interval default interval '5 minutes') returns text language plpgsql set search_path = public as $$
declare ev record; got int;
begin
  insert into public.payment_events (event_key, gateway, event_type, claimed_at) values (p_key, p_gateway, p_type, now()) on conflict (event_key) do nothing;
  get diagnostics got = row_count;
  if got = 1 then return 'claimed'; end if;
  select * into ev from public.payment_events where event_key = p_key for update;
  if ev.processed_at is not null then return 'duplicate'; end if;
  if ev.outcome like 'failed:%' or ev.claimed_at is null or ev.claimed_at < now() - p_stale then
    update public.payment_events set claimed_at = now(), outcome = null where event_key = p_key;
    return 'claimed';
  end if;
  return 'in_flight';
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('ccu_store_mode','ccu_store_env_allowed','ccu_entitlement_envs','ccu_event_claim','ccu_env_immutable') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
end $$;

create or replace function public.ccu_store_owner(p_platform text, p_ref text) returns uuid language sql set search_path = public as $$
  select user_id from public.user_subscriptions where platform = p_platform and purchase_reference = p_ref limit 1
$$;
create or replace function public.ccu_store_load(p_user uuid, p_platform text) returns jsonb language sql set search_path = public as $$
  select to_jsonb(s) from public.user_subscriptions s where s.user_id = p_user and s.platform = p_platform
$$;

/**
 * Records one store order (once) and updates the subscription row, in ONE transaction. Compare-and-swap on the row version: a concurrent change makes it return conflict and the caller recalculates.
 * p_period: {order_id, purchased_at, period_end, price_micros, currency, event_at, restore, reversed_kind}. reversed_kind records an order that was voided/refunded BEFORE we ever saw it paid (the notice arrived first):
 * the order is stored already reversed, so verifying the purchase later cannot grant it.
 * A row update whose event time is older than the row's last event is ignored (stale): an old notice never changes a newer state.
 */
drop function if exists public.ccu_store_commit(uuid, text, text, int, jsonb, jsonb, text);          -- the earlier signature had no environment: it must not stay callable
create or replace function public.ccu_store_commit(p_user uuid, p_platform text, p_ref text, p_expected_version int, p_row jsonb, p_period jsonb, p_actor text default 'system', p_environment text default null)
returns jsonb language plpgsql set search_path = public as $$
declare cur record; per record; new_order boolean := false; restored boolean := false; out_row record; changed boolean := false; amt int := 0; ord text; order_reversed boolean := false; ev timestamptz;
        env text; ex_env text; sub_env text; classified boolean := false;
begin
  if p_platform not in ('google_play','apple') then raise exception 'ccu: store platforms only'; end if;
  perform public.ccu_lock_user(p_user);
  if exists (select 1 from public.user_subscriptions where platform = p_platform and purchase_reference = p_ref and user_id is distinct from p_user) then
    return jsonb_build_object('error', 'purchase_belongs_to_another_account');
  end if;
  -- ENVIRONMENT. Decided here, in the database, from what the caller read from the store: an unknown or missing classification is Unverified and never grants. A production database accepts Production only,
  -- a staging database Sandbox and Test only (ccu_deployment.store_mode, changed only with SQL, never by an API or a browser).
  env := coalesce(nullif(p_period ->> 'environment', ''), nullif(p_environment, ''), 'Unverified');
  if env not in ('Production','Sandbox','Test','Unverified') then env := 'Unverified'; end if;
  ord := p_period ->> 'order_id';
  if env <> 'Unverified' and not public.ccu_store_env_allowed(env) then
    insert into public.store_env_rejections (platform, order_id, purchase_ref, user_id, environment, reason) values (p_platform, ord, p_ref, p_user, env, 'not_allowed_in_' || public.ccu_store_mode());
    perform public.ccu_audit(p_actor, 'store_environment_rejected', coalesce(ord, p_ref), jsonb_build_object('platform', p_platform, 'environment', env, 'mode', public.ccu_store_mode()));
    return jsonb_build_object('error', 'store_environment_not_allowed', 'environment', env);
  end if;
  if p_period is not null and exists (select 1 from public.store_periods where platform = p_platform and order_id = ord and user_id is distinct from p_user) then return jsonb_build_object('error', 'order_belongs_to_another_account'); end if;
  if env <> 'Unverified' then
    select environment into ex_env from public.store_periods where platform = p_platform and order_id = ord;
    select environment into sub_env from public.user_subscriptions where user_id = p_user and platform = p_platform;
    if (ex_env is not null and ex_env <> 'Unverified' and ex_env <> env) or (sub_env is not null and sub_env <> env) then
      insert into public.store_env_rejections (platform, order_id, purchase_ref, user_id, environment, reason) values (p_platform, ord, p_ref, p_user, env, 'environment_mismatch');
      perform public.ccu_audit(p_actor, 'store_environment_mismatch', coalesce(ord, p_ref), jsonb_build_object('platform', p_platform, 'environment', env));
      return jsonb_build_object('error', 'environment_mismatch', 'environment', env);
    end if;
  end if;
  if env = 'Unverified' and (p_period is null or p_period ->> 'reversed_kind' is null) then
    -- Could not be classified: kept for reconciliation, grants nothing, enters no revenue and no subscription row.
    if p_period is not null and ord is not null then
      insert into public.store_periods (user_id, account_ref, platform, purchase_ref, order_id, purchased_at, period_end, price_micros, currency, status, price_source, reconcile_required, reconcile_reason, product_id, base_plan_id, environment)
      values (p_user, p_user, p_platform, p_ref, ord, (p_period ->> 'purchased_at')::timestamptz, (p_period ->> 'period_end')::timestamptz, (p_period ->> 'price_micros')::bigint, nullif(p_period ->> 'currency', ''), 'valid',
              nullif(p_period ->> 'price_source', ''), true, 'environment_unverified', nullif(p_period ->> 'product_id', ''), nullif(p_period ->> 'base_plan_id', ''), 'Unverified')
      on conflict (platform, order_id) do nothing;
    end if;
    perform public.ccu_audit(p_actor, 'store_environment_unverified', coalesce(ord, p_ref), jsonb_build_object('platform', p_platform));
    return jsonb_build_object('error', 'store_environment_unverified');
  end if;
  if p_period is not null then
    ev := (p_period ->> 'event_at')::timestamptz;
    insert into public.store_periods (user_id, account_ref, platform, purchase_ref, order_id, purchased_at, period_end, price_micros, currency, status, reversed_at, reversal_kind, price_source, reconcile_required, reconcile_reason, product_id, base_plan_id, environment)
    values (p_user, p_user, p_platform, p_ref, ord, (p_period ->> 'purchased_at')::timestamptz, (p_period ->> 'period_end')::timestamptz, (p_period ->> 'price_micros')::bigint, nullif(p_period ->> 'currency', ''),
            case when p_period ->> 'reversed_kind' is not null then 'reversed' else 'valid' end, case when p_period ->> 'reversed_kind' is not null then coalesce(ev, now()) end, nullif(p_period ->> 'reversed_kind', ''),
            nullif(p_period ->> 'price_source', ''), coalesce((p_period ->> 'reconcile_reason') is not null, false), nullif(p_period ->> 'reconcile_reason', ''), nullif(p_period ->> 'product_id', ''), nullif(p_period ->> 'base_plan_id', ''), env)
    on conflict (platform, order_id) do nothing returning * into per;
    new_order := found;
    if new_order then
      amt := case when coalesce(p_period ->> 'currency', '') = 'INR' and (p_period ->> 'price_micros') is not null then round(((p_period ->> 'price_micros')::numeric) / 10000)::int else 0 end;
      insert into public.payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status, refunded_paise, kind, captured_at, captured_at_basis, captured_at_estimated, applied_at, store_price_micros, store_currency, environment)
      values (p_user, p_user, p_platform, ord, null, amt, case when p_period ->> 'reversed_kind' is not null then 'refunded' else 'captured' end, 'CCU_MONTHLY', p_ref, 'captured', case when p_period ->> 'reversed_kind' is not null then amt else 0 end, 'store',
              coalesce((p_period ->> 'purchased_at')::timestamptz, now()), 'store_reported', false, now(), (p_period ->> 'price_micros')::bigint, nullif(p_period ->> 'currency', ''), env)
      on conflict do nothing;
    else
      select * into per from public.store_periods where platform = p_platform and order_id = ord for update;
      if per.environment = 'Unverified' and env <> 'Unverified' then
        -- reconciliation: an order that could not be classified now has a classification from the store. This is the ONLY change an environment ever gets.
        update public.store_periods set environment = env where id = per.id;
        classified := true;
        if not exists (select 1 from public.payment_transactions where gateway = p_platform and transaction_id = ord) then
          amt := case when coalesce(p_period ->> 'currency', '') = 'INR' and (p_period ->> 'price_micros') is not null then round(((p_period ->> 'price_micros')::numeric) / 10000)::int else 0 end;
          insert into public.payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_status, plan_id, purchase_reference, settlement_status, refunded_paise, kind, captured_at, captured_at_basis, captured_at_estimated, applied_at, store_price_micros, store_currency, environment)
          values (p_user, p_user, p_platform, ord, null, amt, case when per.status = 'reversed' then 'refunded' else 'captured' end, 'CCU_MONTHLY', p_ref, 'captured', case when per.status = 'reversed' then amt else 0 end, 'store',
                  coalesce(per.purchased_at, (p_period ->> 'purchased_at')::timestamptz, now()), 'store_reported', false, now(), (p_period ->> 'price_micros')::bigint, nullif(p_period ->> 'currency', ''), env)
          on conflict do nothing;
        else
          update public.payment_transactions set environment = env where gateway = p_platform and transaction_id = ord and environment = 'Unverified';
        end if;
      end if;
      if per.status = 'reversed' and per.reversal_kind = 'refund' and coalesce((p_period ->> 'restore')::boolean, false) and ev is not null and ev > coalesce(per.reversed_at, '-infinity') then
        update public.store_periods set status = 'valid', reversed_at = null, reversal_kind = null, restored_at = ev, period_end = greatest(period_end, (p_period ->> 'period_end')::timestamptz) where id = per.id;
        update public.payment_transactions set payment_status = 'captured', refunded_paise = 0 where gateway = p_platform and transaction_id = ord;
        restored := true;
      elsif per.status = 'valid' and (p_period ->> 'period_end')::timestamptz > per.period_end then
        update public.store_periods set period_end = (p_period ->> 'period_end')::timestamptz where id = per.id;                -- the store moved this order's expiry later (for example an extension)
      end if;
      -- an order that was recorded without a verified price is completed when the store later gives one (never the other way round: a verified price is not replaced by "unverified")
      if per.reconcile_required and (p_period ->> 'reconcile_reason') is null and (p_period ->> 'price_source') in ('google_order','apple_transaction') and (p_period ->> 'price_micros') is not null then
        update public.store_periods set price_micros = (p_period ->> 'price_micros')::bigint, currency = nullif(p_period ->> 'currency', ''), price_source = p_period ->> 'price_source', reconcile_required = false, reconcile_reason = null, reconciled_at = now(),
               purchased_at = coalesce((p_period ->> 'purchased_at')::timestamptz, purchased_at) where id = per.id;
        update public.payment_transactions set store_price_micros = (p_period ->> 'price_micros')::bigint, store_currency = nullif(p_period ->> 'currency', ''),
               amount_paise = case when coalesce(p_period ->> 'currency', '') = 'INR' then round(((p_period ->> 'price_micros')::numeric) / 10000)::int else 0 end where gateway = p_platform and transaction_id = ord;
        perform public.ccu_audit(p_actor, 'store_order_price_confirmed', ord, jsonb_build_object('platform', p_platform, 'user_id', p_user, 'source', p_period ->> 'price_source'));
      end if;
    end if;
    select (status = 'reversed') into order_reversed from public.store_periods where platform = p_platform and order_id = ord;
  end if;
  if p_row is not null and env <> 'Unverified' and not coalesce(order_reversed, false) then
    select * into cur from public.user_subscriptions where user_id = p_user and platform = p_platform for update;
    if found then
      if cur.version is distinct from p_expected_version then return jsonb_build_object('conflict', true); end if;
      if cur.last_event_at is not null and (p_row ->> 'last_event_at')::timestamptz < cur.last_event_at then
        select * into out_row from public.user_subscriptions where id = cur.id;
        perform public.ccu_audit(p_actor, 'store_commit_stale', p_ref, jsonb_build_object('platform', p_platform, 'order_id', ord, 'new_order', new_order));
        return jsonb_build_object('ok', true, 'stale', true, 'new_order', new_order, 'restored', restored, 'changed', false, 'sub', to_jsonb(out_row));
      end if;
      update public.user_subscriptions set purchase_reference = p_ref, transaction_reference = coalesce(p_row ->> 'transaction_reference', transaction_reference),
             subscription_status = p_row ->> 'subscription_status', mandate_status = p_row ->> 'mandate_status', auto_renew_status = (p_row ->> 'auto_renew_status')::boolean,
             purchase_date = coalesce(purchase_date, (p_row ->> 'purchase_date')::timestamptz), expiry_date = (p_row ->> 'expiry_date')::timestamptz, grace_until = (p_row ->> 'grace_until')::timestamptz,
             verification_status = p_row ->> 'verification_status', last_event_at = (p_row ->> 'last_event_at')::timestamptz, version = cur.version + 1
       where id = cur.id returning * into out_row;
      changed := cur.subscription_status is distinct from out_row.subscription_status or cur.expiry_date is distinct from out_row.expiry_date or cur.auto_renew_status is distinct from out_row.auto_renew_status or cur.grace_until is distinct from out_row.grace_until;
    else
      if p_expected_version is not null then return jsonb_build_object('conflict', true); end if;
      insert into public.user_subscriptions (user_id, account_ref, platform, product_id, purchase_reference, transaction_reference, subscription_status, mandate_status, auto_renew_status, purchase_date, expiry_date, grace_until, verification_status, last_event_at, version, environment)
      values (p_user, p_user, p_platform, coalesce(p_row ->> 'product_id', 'CCU_MONTHLY'), p_ref, p_row ->> 'transaction_reference', p_row ->> 'subscription_status', p_row ->> 'mandate_status', (p_row ->> 'auto_renew_status')::boolean,
              (p_row ->> 'purchase_date')::timestamptz, (p_row ->> 'expiry_date')::timestamptz, (p_row ->> 'grace_until')::timestamptz, p_row ->> 'verification_status', (p_row ->> 'last_event_at')::timestamptz, 1, env)
      returning * into out_row;
      changed := true;
    end if;
  else
    select * into out_row from public.user_subscriptions where user_id = p_user and platform = p_platform;
  end if;
  perform public.ccu_audit(p_actor, 'store_commit', p_ref, jsonb_build_object('platform', p_platform, 'order_id', ord, 'new_order', new_order, 'restored', restored, 'changed', changed, 'order_reversed', coalesce(order_reversed, false)));
  return jsonb_build_object('ok', true, 'new_order', new_order, 'restored', restored, 'changed', changed, 'order_reversed', coalesce(order_reversed, false), 'sub', case when out_row.id is null then null else to_jsonb(out_row) end);
end $$;

/**
 * A refund / void / revocation. With an order id it reverses ONLY that order. Without one (a Google "subscription revoked" notice names the purchase token, not an order) it reverses the
 * still-valid orders of that purchase token. A newer valid order keeps the account's access. Safe to repeat, and an event older than a later restoration of the order is ignored.
 */
create or replace function public.ccu_store_reverse(p_user uuid, p_platform text, p_order_id text, p_kind text, p_actor text default 'system', p_event_at timestamptz default null, p_ref text default null)
returns jsonb language plpgsql set search_path = public as $$
declare per record; cur record; best timestamptz; new_exp timestamptz; ended boolean := false; new_status text; n int := 0; ev timestamptz := coalesce(p_event_at, now());
begin
  if p_kind not in ('refund','revoke','void') then raise exception 'ccu: bad store reversal kind'; end if;
  if p_order_id is null and p_ref is null then raise exception 'ccu: an order id or a purchase reference is required'; end if;
  perform public.ccu_lock_user(p_user);
  if exists (select 1 from public.store_periods where platform = p_platform and user_id is distinct from p_user and ((p_order_id is not null and order_id = p_order_id) or (p_order_id is null and purchase_ref = p_ref))) then
    return jsonb_build_object('error', 'order_belongs_to_another_account');
  end if;
  if not exists (select 1 from public.store_periods where platform = p_platform and ((p_order_id is not null and order_id = p_order_id) or (p_order_id is null and purchase_ref = p_ref))) then
    return jsonb_build_object('unknown_order', true, 'changed', false);
  end if;
  if not exists (select 1 from public.store_periods where platform = p_platform and status = 'valid' and ((p_order_id is not null and order_id = p_order_id) or (p_order_id is null and purchase_ref = p_ref))) then
    return jsonb_build_object('duplicate', true, 'changed', false);
  end if;
  for per in select * from public.store_periods where platform = p_platform and status = 'valid' and ((p_order_id is not null and order_id = p_order_id) or (p_order_id is null and purchase_ref = p_ref)) for update loop
    if per.restored_at is not null and ev <= per.restored_at then continue; end if;                       -- this reversal is older than the order's restoration
    update public.store_periods set status = 'reversed', reversed_at = ev, reversal_kind = p_kind where id = per.id;
    update public.payment_transactions set payment_status = 'refunded', refunded_paise = amount_paise where gateway = p_platform and transaction_id = per.order_id;
    n := n + 1;
  end loop;
  if n = 0 then return jsonb_build_object('stale', true, 'changed', false); end if;
  select max(period_end) into best from public.store_periods where user_id = p_user and platform = p_platform and status = 'valid' and public.ccu_store_env_allowed(environment);
  select * into cur from public.user_subscriptions where user_id = p_user and platform = p_platform for update;
  if found then
    new_exp := case when best is null then least(coalesce(cur.expiry_date, now()), now()) else least(coalesce(cur.expiry_date, best), best) end;
    ended := new_exp <= now();
    new_status := case when ended then (case p_kind when 'refund' then 'refunded' else 'revoked' end) else cur.subscription_status end;
    update public.user_subscriptions set expiry_date = new_exp, subscription_status = new_status, auto_renew_status = case when ended then false else auto_renew_status end,
           grace_until = case when ended then null else grace_until end, version = version + 1 where id = cur.id;
  end if;
  perform public.ccu_audit(p_actor, 'store_reversal', coalesce(p_order_id, p_ref), jsonb_build_object('platform', p_platform, 'kind', p_kind, 'user_id', p_user, 'orders', n, 'ended', ended, 'expiry', new_exp));
  return jsonb_build_object('changed', true, 'reversed_now', true, 'orders', n, 'ended', ended, 'expiry', new_exp, 'user_id', p_user);
end $$;

-- ---------------------------------------------------------------- deferred store notices
-- A Google "voided purchase" (or revoked) notice can arrive before the app has verified the purchase, so no account owns that purchase token yet. It is KEPT here as pending, never applied to anyone,
-- and is processed once the token is verified and bound to an account: it then reverses only the order it names (after the order is checked against Google). A pending notice that stays unresolved is reported to the admins.
create table if not exists public.store_pending_events (
  id             uuid primary key default gen_random_uuid(),
  platform       text not null check (platform in ('google_play','apple')),
  purchase_token text not null,
  order_id       text not null default '',                  -- '' for a token-level revocation (Google "subscription revoked" names no order)
  kind           text not null check (kind in ('void','revoke')),
  event_key      text not null,                             -- the notification that first carried it (payment_events.event_key)
  event_at       timestamptz not null,
  received_at    timestamptz not null default now(),
  status         text not null default 'pending' check (status in ('pending','resolved','rejected')),
  resolved_at    timestamptz,
  resolved_user  uuid,
  outcome        text,
  attempts       int not null default 0,
  last_attempt_at timestamptz,
  alerted_at     timestamptz,
  unique (platform, purchase_token, order_id, kind)
);
create index if not exists store_pending_open_idx on public.store_pending_events (platform, purchase_token) where status = 'pending';
alter table public.store_pending_events enable row level security;
revoke all on public.store_pending_events from anon, authenticated;

create or replace function public.ccu_store_pend(p_platform text, p_token text, p_order_id text, p_kind text, p_event_at timestamptz, p_key text) returns jsonb language plpgsql set search_path = public as $$
declare r record; n int;
begin
  if p_platform not in ('google_play','apple') or p_kind not in ('void','revoke') then raise exception 'ccu: bad pending notice'; end if;
  insert into public.store_pending_events (platform, purchase_token, order_id, kind, event_key, event_at)
  values (p_platform, p_token, coalesce(p_order_id, ''), p_kind, p_key, coalesce(p_event_at, now())) on conflict (platform, purchase_token, order_id, kind) do nothing returning * into r;
  get diagnostics n = row_count;
  if n = 1 then perform public.ccu_audit('gateway:' || p_platform, 'store_notice_pending', coalesce(nullif(p_order_id, ''), p_token), jsonb_build_object('platform', p_platform, 'kind', p_kind)); end if;
  return jsonb_build_object('created', n = 1);
end $$;

create or replace function public.ccu_store_pending_take(p_platform text, p_token text) returns jsonb language sql set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'order_id', nullif(order_id, ''), 'kind', kind, 'event_at', event_at) order by event_at), '[]'::jsonb)
  from public.store_pending_events where platform = p_platform and purchase_token = p_token and status = 'pending'
$$;

create or replace function public.ccu_store_pending_resolve(p_id uuid, p_user uuid, p_status text, p_outcome text) returns void language plpgsql set search_path = public as $$
begin
  if p_status not in ('resolved','rejected') then raise exception 'ccu: bad pending status'; end if;
  update public.store_pending_events set status = p_status, resolved_at = now(), resolved_user = p_user, outcome = left(p_outcome, 200), attempts = attempts + 1, last_attempt_at = now() where id = p_id and status = 'pending';
  if found then perform public.ccu_audit('system', 'store_notice_' || p_status, p_id::text, jsonb_build_object('user_id', p_user, 'outcome', left(p_outcome, 200))); end if;
end $$;

/** Pending notices older than p_older that no admin has been told about yet: returned once, and marked as alerted so the alert is not repeated. */
create or replace function public.ccu_store_pending_due(p_older interval) returns jsonb language plpgsql set search_path = public as $$
declare out jsonb;
begin
  with due as (update public.store_pending_events set alerted_at = now() where status = 'pending' and alerted_at is null and received_at < now() - p_older returning *)
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'platform', platform, 'order_id', nullif(order_id, ''), 'kind', kind, 'received_at', received_at) order by received_at), '[]'::jsonb) into out from due;
  return out;
end $$;

/** For the administrators: store orders recorded without a verified price, and notices still waiting for their purchase to be verified. */
create or replace function public.ccu_store_report() returns jsonb language sql set search_path = public as $$
  select jsonb_build_object(
    'orders_to_reconcile', coalesce((select jsonb_agg(jsonb_build_object('platform', platform, 'order_id', order_id, 'ref', purchase_ref, 'user_id', user_id, 'reason', reconcile_reason, 'environment', environment, 'purchased_at', purchased_at, 'period_end', period_end) order by created_at) from public.store_periods where reconcile_required), '[]'::jsonb),
    'pending_notices', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'platform', platform, 'order_id', nullif(order_id, ''), 'kind', kind, 'received_at', received_at, 'alerted', alerted_at is not null) order by received_at) from public.store_pending_events where status = 'pending'), '[]'::jsonb),
    'rejected_notices', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'platform', platform, 'order_id', nullif(order_id, ''), 'kind', kind, 'outcome', outcome, 'resolved_at', resolved_at) order by resolved_at) from public.store_pending_events where status = 'rejected'), '[]'::jsonb),
    'store_mode', public.ccu_store_mode(),
    'environment_rejections', coalesce((select jsonb_agg(jsonb_build_object('platform', platform, 'order_id', order_id, 'environment', environment, 'reason', reason, 'user_id', user_id, 'at', created_at) order by created_at desc) from (select * from public.store_env_rejections order by created_at desc limit 100) r), '[]'::jsonb),
    'unverified_environment_orders', coalesce((select jsonb_agg(jsonb_build_object('platform', platform, 'order_id', order_id, 'user_id', user_id, 'purchased_at', purchased_at) order by created_at) from public.store_periods where environment = 'Unverified' and reconcile_required), '[]'::jsonb))
$$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('ccu_store_owner','ccu_store_load','ccu_store_commit','ccu_store_reverse','ccu_store_pend','ccu_store_pending_take','ccu_store_pending_resolve','ccu_store_pending_due','ccu_store_report','ccu_store_mode','ccu_store_env_allowed','ccu_entitlement_envs') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
end $$;

