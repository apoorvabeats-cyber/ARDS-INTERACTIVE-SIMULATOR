-- CCU: Razorpay test/live environment isolation (owner decision D3, approved in principle).
-- Run AFTER ccu-payment-integrity-migration.sql (it needs ccu_deployment, ccu_audit, payment_transactions.environment). Safe to run twice.
-- STATUS: written on the feature branch, tested locally against a real PostgreSQL. NOT applied to any Supabase project. Do not run it on production without the owner's separate approval.
--
-- The rule (security-review/09-razorpay-isolation-risk.md, section 9.4):
--   * The DATABASE declares what it is: ccu_deployment.store_mode = 'production' or 'staging' (changed only with SQL, never by an API). A missing row means production.
--     production database -> the Razorpay key must be a LIVE key (rzp_live_...), rows are recorded as environment 'Production'.
--     staging database    -> the Razorpay key must be a TEST key (rzp_test_...), rows are recorded as environment 'Test'.
--   * The SERVER derives the key mode from the key it actually holds (never from a setting) and passes it with every write. Anything else is refused: fail closed.
--   * The DATABASE re-checks it: ccu_begin_checkout and ccu_settle_payment raise when the mode passed is missing or does not match, and a trigger refuses ANY Razorpay row whose
--     environment is not this database's. So even a buggy or misconfigured function cannot put a Test row into a production ledger or a Production-labelled row into staging.
--   * The old signatures of the two functions are dropped, so a caller that does not pass the key mode cannot reach them.
-- Not done here (needs the independent payment reviewer, see 09 sections 9.4 items 4-6): binding orders to the project through provider notes, backfill of historical rows, drift report.

-- ---------------------------------------------------------------- what this database expects
create or replace function public.ccu_payment_env() returns text language sql stable set search_path = public as $$
  select case when public.ccu_store_mode() = 'staging' then 'test' else 'live' end          -- production (or a missing row) -> live: the strict one
$$;

/** The environment label a Razorpay row must carry here. Raises unless p_key_mode (what the SERVER verified from its key) is exactly this database's mode. */
create or replace function public.ccu_payment_row_env(p_key_mode text) returns text language plpgsql stable set search_path = public as $$
declare exp text := public.ccu_payment_env();
begin
  if p_key_mode is null or p_key_mode not in ('live','test') then raise exception 'ccu: gateway_environment_unknown' using errcode = '23514'; end if;
  if p_key_mode <> exp then raise exception 'ccu: gateway_environment_mismatch' using errcode = '23514'; end if;
  return case exp when 'live' then 'Production' else 'Test' end;
end $$;

/** Called by the server before it talks to Razorpay or writes a payment. Never raises: answers { ok, ... } and writes an audit row when it refuses. */
create or replace function public.ccu_gateway_env_check(p_key_mode text, p_actor text default 'system') returns jsonb language plpgsql set search_path = public as $$
declare exp text := public.ccu_payment_env();
begin
  if p_key_mode is null or p_key_mode not in ('live','test') then
    perform public.ccu_audit(p_actor, 'gateway_environment_unknown', 'razorpay', jsonb_build_object('expected', exp, 'store_mode', public.ccu_store_mode()));
    return jsonb_build_object('ok', false, 'error', 'gateway_environment_unknown', 'expected', exp);
  end if;
  if p_key_mode <> exp then
    perform public.ccu_audit(p_actor, 'gateway_environment_mismatch', 'razorpay', jsonb_build_object('key_mode', p_key_mode, 'expected', exp, 'store_mode', public.ccu_store_mode()));
    return jsonb_build_object('ok', false, 'error', 'gateway_environment_mismatch', 'expected', exp);
  end if;
  return jsonb_build_object('ok', true, 'key_mode', p_key_mode, 'expected', exp, 'store_mode', public.ccu_store_mode(), 'environment', case exp when 'live' then 'Production' else 'Test' end);
end $$;

/** Last line of defence: no Razorpay payment row can be inserted with an environment that is not this database's, whoever writes it (the service key included). */
create or replace function public.ccu_razorpay_env_guard() returns trigger language plpgsql set search_path = public as $$
begin
  if new.gateway = 'razorpay' and new.environment is distinct from (case public.ccu_payment_env() when 'live' then 'Production' else 'Test' end) then
    raise exception 'ccu: gateway_environment_mismatch (% row in a % database)', new.environment, public.ccu_store_mode() using errcode = '23514';
  end if;
  return new;
end $$;
drop trigger if exists payment_transactions_razorpay_env_guard on public.payment_transactions;
create trigger payment_transactions_razorpay_env_guard before insert on public.payment_transactions for each row execute function public.ccu_razorpay_env_guard();

-- ---------------------------------------------------------------- the two writers, now taking the verified key mode
-- The earlier signatures must not stay callable (they did not pass a key mode).
drop function if exists public.ccu_settle_payment(uuid, text, text, text, int, text, text, timestamptz, timestamptz, text, text);
drop function if exists public.ccu_begin_checkout(uuid, text, int, text, int, text, text, text);

create or replace function public.ccu_settle_payment(
  p_user uuid, p_gateway text, p_payment_id text, p_order_ref text, p_amount int, p_method text, p_kind text,
  p_provider_start timestamptz default null, p_provider_end timestamptz default null, p_actor text default 'system', p_reason text default null, p_key_mode text default null)
returns jsonb language plpgsql set search_path = public as $$
declare tx record; cap timestamptz := now(); sync jsonb; mand jsonb := jsonb_build_object('extra','[]'::jsonb); recovered boolean := false; pr record; rev jsonb := null; plan_v int; exp_env text;
begin
  exp_env := public.ccu_payment_row_env(p_key_mode);                       -- raises gateway_environment_mismatch unless the key mode the server verified is this database's mode
  if p_gateway <> 'razorpay' then raise exception 'ccu: website payments only'; end if;
  if p_kind not in ('order','subscription','renewal') then raise exception 'ccu: bad payment kind'; end if;
  perform public.ccu_lock_user(p_user);
  select * into tx from public.payment_transactions where gateway = p_gateway and transaction_id = p_payment_id;
  if found then
    if tx.user_id is distinct from p_user then raise exception 'payment_belongs_to_another_account'; end if;
    if tx.environment is distinct from exp_env then raise exception 'ccu: gateway_environment_mismatch' using errcode = '23514'; end if;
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
      if tx.environment is distinct from exp_env then raise exception 'ccu: gateway_environment_mismatch' using errcode = '23514'; end if;
      update public.payment_transactions set transaction_id = p_payment_id, payment_status = 'captured', payment_method = p_method, amount_paise = p_amount, settlement_status = 'captured', failure_reason = null, captured_at = cap
       where id = tx.id returning * into tx;
    else
      insert into public.payment_transactions (user_id, account_ref, gateway, transaction_id, order_id, amount_paise, payment_method, payment_status, plan_id, purchase_reference, settlement_status, kind, captured_at, environment)
      values (p_user, p_user, p_gateway, p_payment_id, p_order_ref, p_amount, p_method, 'captured', 'CCU_MONTHLY', p_order_ref, 'captured', case when p_kind = 'order' then 'order' else 'renewal' end, cap, exp_env) returning * into tx;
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

create or replace function public.ccu_begin_checkout(
  p_user uuid, p_mode text, p_amount int, p_plan_id text, p_plan_version int, p_terms_version text, p_consent_version text, p_consent_sha text, p_key_mode text default null)
returns jsonb language plpgsql set search_path = public as $$
declare t record; m record; cid uuid; stale jsonb := '[]'::jsonb; s record; exp_env text;
begin
  exp_env := public.ccu_payment_row_env(p_key_mode);                       -- raises gateway_environment_mismatch unless the key mode the server verified is this database's mode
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
      if t.environment is distinct from exp_env then return jsonb_build_object('error', 'gateway_environment_mismatch'); end if;       -- an open order made under another environment is never reused
      if t.order_id like 'pending:%' then return jsonb_build_object('error', 'checkout_in_progress'); end if;
      return jsonb_build_object('reuse', true, 'order_id', t.order_id, 'amount', t.amount_paise, 'stale_mandates', stale);
    end if;
    insert into public.payment_transactions (user_id, account_ref, gateway, order_id, amount_paise, payment_status, plan_id, purchase_reference, kind, plan_version, environment)
    values (p_user, p_user, 'razorpay', 'pending:' || gen_random_uuid()::text, p_amount, 'created', p_plan_id, null, 'order', p_plan_version, exp_env) returning * into t;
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

-- ---------------------------------------------------------------- who may call these: the server key only
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('ccu_payment_env','ccu_payment_row_env','ccu_gateway_env_check','ccu_razorpay_env_guard','ccu_settle_payment','ccu_begin_checkout') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
end $$;
