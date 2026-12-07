-- ccu-replay-order-fg-rollback.sql  (PROPOSAL rollback for F-G; NOT applied anywhere)
-- Restores ccu_replay_web to the version in ccu-payment-integrity-migration.sql (ordering by captured_at only). The guard refuses to run unless the function is the F-G version.
-- Rolling back changes the function only; each account's period_start/period_end/expiry_date is recomputed at its next sync, exactly as after the forward change.
begin;
do $guard$
declare cur_src text;
begin
  select prosrc into cur_src from pg_proc where proname = 'ccu_replay_web' and pronamespace = 'public'::regnamespace and pronargs = 1;
  if cur_src is null or cur_src not like '%REPLAY ORDER (the F-G change)%' then raise exception 'ccu_replay_web is not the F-G version: refusing to continue, nothing was changed'; end if;
end $guard$;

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

commit;
