-- Critical Care Universe: payment integrity (PR 59 remediation).
-- Run in Supabase > SQL Editor AFTER ccu-access-migration.sql. Read it first. Nothing here is deployed by the repository.
-- It is additive and idempotent: it creates tables, columns, indexes and functions, backfills the new ledger from payments that already exist,
-- and it DROPS NOTHING. If it finds duplicate subscription rows it stops with a clear message and changes nothing.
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
alter table public.payment_transactions add column if not exists applied_at    timestamptz;          -- set in the same transaction that grants the entitlement
alter table public.payment_transactions add column if not exists apply_error   text;
alter table public.payment_transactions add column if not exists plan_version  int not null default 1;
update public.payment_transactions set kind = 'subscription' where kind = 'order' and order_id like 'sub\_%' and transaction_id is null;
update public.payment_transactions set kind = 'renewal'      where kind = 'order' and order_id like 'sub\_%' and transaction_id is not null;
update public.payment_transactions set kind = 'store'        where gateway <> 'razorpay' and kind <> 'store';
-- The old schema did not store the capture time. A payment that was never changed after capture was last touched AT capture (updated_at); for one that was refunded later, updated_at is the refund time, so the order time is used instead.
update public.payment_transactions set captured_at = case when payment_status = 'captured' then coalesce(updated_at, created_at) else created_at end where payment_status in ('captured','partially_refunded','refunded') and captured_at is null;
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
create index if not exists payment_periods_user_idx on public.payment_periods (user_id, captured_at);
drop trigger if exists payment_periods_touch on public.payment_periods;
create trigger payment_periods_touch before update on public.payment_periods for each row execute function public.ccu_touch_updated_at();
alter table public.payment_periods enable row level security;
drop policy if exists payment_periods_read_own on public.payment_periods;
create policy payment_periods_read_own on public.payment_periods for select to authenticated using (auth.uid() = user_id);
revoke all on public.payment_periods from anon;
revoke insert, update, delete, truncate, references, trigger on public.payment_periods from authenticated;
grant select on public.payment_periods to authenticated;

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
  last_event_at timestamptz,
  applied_at    timestamptz,                                -- null while the payment itself is not recorded yet (reversal arrived first)
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (gateway, reversal_id)
);
create index if not exists payment_reversals_payment_idx on public.payment_reversals (gateway, payment_id);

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
  status                 text not null default 'created' check (status in ('created','authenticated','active','pending','halted','cancel_requested','cancelled','completed','superseded','abandoned')),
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

/** Replays the account's VALID payments in the order they were captured and assigns each its period. Returns the paid-through instant (null if none). */
create or replace function public.ccu_replay_web(p_user uuid) returns timestamptz language plpgsql set search_path = public as $$
declare r record; cur timestamptz := null; s timestamptz; e timestamptz;
begin
  for r in select id, captured_at, provider_start, provider_end from public.payment_periods where user_id = p_user and status = 'valid' order by captured_at, created_at, id loop
    s := greatest(coalesce(r.provider_start, r.captured_at), coalesce(cur, '-infinity'::timestamptz));
    if r.provider_start is not null and r.provider_end is not null and s = r.provider_start then e := r.provider_end; else e := public.ccu_add_month(s); end if;
    update public.payment_periods set period_start = s, period_end = e where id = r.id and (period_start is distinct from s or period_end is distinct from e);
    cur := e;
  end loop;
  return cur;
end $$;

/** Rebuilds the website subscription row from the ledger and the mandates. The row is a summary; the ledger is the truth. */
create or replace function public.ccu_sync_web(p_user uuid) returns jsonb language plpgsql set search_path = public as $$
declare cur timestamptz; any_valid boolean; last_pay text; first_cap timestamptz; m_status text; has_active boolean; sub_status text; row_exists boolean; old_exp timestamptz;
begin
  cur := public.ccu_replay_web(p_user);
  select exists (select 1 from public.payment_periods where user_id = p_user and status = 'valid') into any_valid;
  select payment_id into last_pay from public.payment_periods where user_id = p_user and status = 'valid' order by captured_at desc, id desc limit 1;
  select min(captured_at) into first_cap from public.payment_periods where user_id = p_user and status = 'valid';
  select exists (select 1 from public.payment_mandates where user_id = p_user and status = 'active') into has_active;
  select coalesce((select case status when 'active' then 'active' when 'cancel_requested' then 'cancel_requested' when 'pending' then 'pending' when 'authenticated' then 'pending' when 'created' then 'pending'
                                      when 'halted' then 'halted' when 'cancelled' then 'cancelled' when 'completed' then 'cancelled' else 'none' end
                     from public.payment_mandates where user_id = p_user and status not in ('abandoned','superseded')
                    order by case status when 'active' then 1 when 'pending' then 2 when 'authenticated' then 3 when 'created' then 4 when 'cancel_requested' then 5 when 'halted' then 6 else 7 end, created_at desc limit 1), 'none') into m_status;
  select true, expiry_date into row_exists, old_exp from public.user_subscriptions where user_id = p_user and platform = 'web';
  if not found then
    if not any_valid then return jsonb_build_object('synced', false); end if;
  end if;
  sub_status := case when any_valid then (case when cur > now() then 'active' else 'expired' end) else 'refunded' end;
  insert into public.user_subscriptions as us (user_id, account_ref, platform, product_id, purchase_reference, transaction_reference, subscription_status, mandate_status, auto_renew_status,
                                               purchase_date, expiry_date, grace_until, verification_status, last_event_at, version)
  values (p_user, p_user, 'web', 'CCU_MONTHLY', 'web:' || p_user::text, last_pay, sub_status, m_status, has_active, first_cap, cur, null, 'verified', now(), 0)
  on conflict (user_id, platform) where user_id is not null do update set
    transaction_reference = coalesce(excluded.transaction_reference, us.transaction_reference),
    subscription_status   = excluded.subscription_status,
    mandate_status        = excluded.mandate_status,
    auto_renew_status     = excluded.auto_renew_status,
    purchase_date         = coalesce(excluded.purchase_date, us.purchase_date),
    expiry_date           = case when any_valid then excluded.expiry_date else least(coalesce(us.expiry_date, now()), now()) end,
    grace_until           = null,
    verification_status   = 'verified',
    last_event_at         = now(),
    version               = us.version + 1;
  return jsonb_build_object('synced', true, 'expiry', (select expiry_date from public.user_subscriptions where user_id = p_user and platform = 'web'), 'status', sub_status, 'mandate', m_status);
end $$;

/** Recomputes how much of a payment has been reversed, from ALL its reversal rows, and applies only that payment's effect to the ledger. */
create or replace function public.ccu_recompute_payment(p_gateway text, p_payment_id text, p_actor text, p_reason text) returns jsonb language plpgsql set search_path = public as $$
declare tx record; counted int; total int; full_rev boolean; prev_reversed int; prev_status text; sync jsonb;
begin
  select * into tx from public.payment_transactions where gateway = p_gateway and transaction_id = p_payment_id;
  if not found or tx.user_id is null then return jsonb_build_object('linked', false); end if;
  select coalesce(sum(counted_paise), 0) into counted from public.payment_reversals where gateway = p_gateway and payment_id = p_payment_id;
  total := least(counted, tx.amount_paise); full_rev := total >= tx.amount_paise and tx.amount_paise > 0;
  select reversed_paise, status into prev_reversed, prev_status from public.payment_periods where gateway = p_gateway and payment_id = p_payment_id;
  update public.payment_transactions set refunded_paise = total, payment_status = case when full_rev then 'refunded' when total > 0 then 'partially_refunded' else 'captured' end where id = tx.id;
  update public.payment_periods set reversed_paise = total, reversal_status = case when full_rev then 'full' when total > 0 then 'partial' else 'none' end,
         status = case when full_rev then 'reversed' else 'valid' end, payment_status = case when full_rev then 'refunded' when total > 0 then 'partially_refunded' else 'captured' end
   where gateway = p_gateway and payment_id = p_payment_id;
  update public.payment_reversals set user_id = tx.user_id, applied_at = coalesce(applied_at, now()) where gateway = p_gateway and payment_id = p_payment_id;
  sync := public.ccu_sync_web(tx.user_id);
  if prev_reversed is distinct from total then
    perform public.ccu_audit(p_actor, 'reversal_applied', p_payment_id, jsonb_build_object('user_id', tx.user_id, 'reversed_paise', total, 'full', full_rev, 'reason', p_reason));
  end if;
  return jsonb_build_object('linked', true, 'user_id', tx.user_id, 'reversed_paise', total, 'full', full_rev, 'partial', total > 0 and not full_rev, 'changed', prev_reversed is distinct from total, 'sync', sync);
end $$;

/** A mandate was charged successfully: it becomes the one active mandate. Any other live mandate of the account is superseded and returned so the caller can cancel it with the provider. */
create or replace function public.ccu_mandate_charged(p_user uuid, p_ref text) returns jsonb language plpgsql set search_path = public as $$
declare m record; extra jsonb := '[]'::jsonb; o record;
begin
  select * into m from public.payment_mandates where gateway = 'razorpay' and provider_ref = p_ref;
  if not found then
    insert into public.payment_mandates (user_id, account_ref, provider_ref, status, activated_at, provider_status)
    values (p_user, p_user, p_ref, 'active', now(), 'active') returning * into m;    -- a mandate that predates the mandate table: no consent record exists for it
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
  if m.status in ('created','authenticated','pending','halted') then
    for o in update public.payment_mandates set status = 'superseded', last_event_at = now() where user_id = p_user and id <> m.id and status in ('created','authenticated','active','pending','halted') returning id, provider_ref, status loop
      extra := extra || jsonb_build_array(jsonb_build_object('ref', o.provider_ref, 'was_live', true));
      insert into public.payment_mandate_events (mandate_id, event, detail) values (o.id, 'superseded', jsonb_build_object('by', p_ref));
    end loop;
    update public.payment_mandates set status = 'active', activated_at = coalesce(activated_at, now()), provider_status = 'active' where id = m.id;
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
  update public.payment_mandates set status = to_status, provider_status = p_provider_status, last_event_at = coalesce(p_event_at, last_event_at),       -- ordering uses the PROVIDER's event times only, never our own clock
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
                    where user_id = p_user and status in ('active','authenticated','pending','halted') order by created_at desc limit 1), 'null'::jsonb)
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
         cancelled_at = case when to_status = 'cancelled' then coalesce(cancelled_at, now()) else cancelled_at end, last_error = null, last_event_at = now() where id = m.id;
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

-- ---------------------------------------------------------------- who may call these: the server key only
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('ccu_audit','ccu_lock_user','ccu_replay_web','ccu_sync_web','ccu_recompute_payment','ccu_mandate_charged','ccu_settle_payment','ccu_record_reversal','ccu_record_dispute',
              'ccu_begin_checkout','ccu_attach_checkout','ccu_fail_checkout','ccu_mandate_event','ccu_mandate_for_cancel','ccu_mandate_cancel_result','ccu_mandates_to_cleanup','ccu_mandate_cleanup_result',
              'ccu_admin_recalc','ccu_admin_inspect_payment','ccu_unapplied','ccu_active_plan','ccu_expected_amount','ccu_resolve_owner','ccu_payment_failed') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
end $$;

-- ================================================================ 7. backfill: payments that already exist enter the ledger, then every affected website subscription is rebuilt from it
insert into public.payment_periods (user_id, account_ref, gateway, payment_id, order_ref, tx_id, amount_paise, plan_version, captured_at, payment_status, status, reversal_status, reversed_paise)
select t.user_id, t.account_ref, 'razorpay', t.transaction_id, t.order_id, t.id, t.amount_paise, t.plan_version, coalesce(t.captured_at, t.created_at), t.payment_status,
       case when t.payment_status = 'refunded' then 'reversed' else 'valid' end,
       case when t.payment_status = 'refunded' then 'full' when t.payment_status = 'partially_refunded' then 'partial' else 'none' end, t.refunded_paise
  from public.payment_transactions t
 where t.gateway = 'razorpay' and t.transaction_id is not null and t.user_id is not null and t.payment_status in ('captured','partially_refunded','refunded')
on conflict (gateway, payment_id) do nothing;
update public.payment_transactions t set applied_at = coalesce(t.applied_at, now()) where t.gateway = 'razorpay' and t.transaction_id is not null and exists (select 1 from public.payment_periods p where p.gateway = 'razorpay' and p.payment_id = t.transaction_id);
do $$ declare u uuid; begin
  for u in select distinct user_id from public.payment_periods where user_id is not null loop perform public.ccu_sync_web(u); end loop;
end $$;
