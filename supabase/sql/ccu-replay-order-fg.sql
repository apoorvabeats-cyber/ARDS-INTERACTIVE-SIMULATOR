-- ccu-replay-order-fg.sql  (PROPOSAL, finding F-G; NOT applied anywhere)
-- Changes ONE thing in ONE function: the order in which public.ccu_replay_web replays an account's valid payments.
-- Before: by captured_at (the moment OUR server recorded the payment).  After: by the provider's own billing-cycle start, when EVERY valid payment of the account carries a
-- complete and plausible cycle; otherwise by captured_at exactly as before. The chaining arithmetic, the legacy/floor handling, the signature, owner, ACL and
-- search_path are untouched. Nothing is written to any table by this script; period_start/period_end and user_subscriptions.expiry_date are recomputed
-- the next time ccu_sync_web runs for an account (a payment, refund, dispute, mandate or admin event), never in bulk.
-- Safety: the script stops without changing anything unless the function currently in the database is byte-identical to the one this proposal was written against.
begin;

do $guard$
declare cur_src text; cur_sha text;
begin
  select prosrc into cur_src from pg_proc where proname = 'ccu_replay_web' and pronamespace = 'public'::regnamespace and pronargs = 1;
  if cur_src is null then raise exception 'ccu_replay_web(uuid) not found: refusing to continue'; end if;
  cur_sha := encode(sha256(convert_to(cur_src, 'UTF8')), 'hex');
  if cur_sha <> '0479fd51259fcdb9baa65932b485162bf0c7be79017c55b60c8eb7887ac70463' then
    raise exception 'ccu_replay_web is not the expected version (sha256 %): refusing to continue, nothing was changed', cur_sha;
  end if;
end $guard$;

create or replace function public.ccu_replay_web(p_user uuid) returns timestamptz language plpgsql set search_path = public as $$
declare r record; cur timestamptz := null; lcur timestamptz := null; fl timestamptz; s timestamptz; e timestamptz; use_cycles boolean;
begin
  select paid_through into fl from public.entitlement_floors where user_id = p_user and voided_at is null;
  cur := fl;
  -- REPLAY ORDER (the F-G change). The account's payments are placed by their provider cycle start ONLY when EVERY valid payment of the account carries a complete,
  -- forward (end after start) cycle that had already begun when we recorded the payment (start not later than captured_at). If even one payment fails that test the whole
  -- account is replayed by captured_at, exactly as before (mixing the two kinds of timestamp can reorder payments wrongly). Ties: captured_at, created_at, id.
  select not exists (select 1 from public.payment_periods where user_id = p_user and status = 'valid'
                      and not (provider_start is not null and provider_end is not null and provider_end > provider_start and provider_start <= captured_at)) into use_cycles;
  for r in select id, captured_at, provider_start, provider_end, legacy from public.payment_periods where user_id = p_user and status = 'valid'
           order by case when use_cycles then provider_start else captured_at end, captured_at, created_at, id loop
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

commit;
