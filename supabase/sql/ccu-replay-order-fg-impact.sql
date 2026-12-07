-- ccu-replay-order-fg-impact.sql  (READ-ONLY; PROPOSAL; NOT executed anywhere)
-- Run in the SQL editor of ccu-staging only after separate approval. Contains SELECT statements only, no writes, no function creation.

-- QUERY 1 (identity of the deployed function; the F-G migration refuses to run unless this equals 0479fd51259fcdb9baa65932b485162bf0c7be79017c55b60c8eb7887ac70463)
select encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') as deployed_ccu_replay_web_sha256, proowner::regrole::text as owner, proacl::text as acl, proconfig
  from pg_proc where proname = 'ccu_replay_web' and pronamespace = 'public'::regnamespace and pronargs = 1;

-- QUERY 2 (the impact): one row per website account that has valid payments. Replays each account's payments twice in this query only:
-- "current" = the order in use today (captured_at), "proposed" = the F-G order (provider cycle start, only for accounts whose every valid payment has a complete plausible cycle). The chaining arithmetic is copied from ccu_replay_web, including the entitlement floor and legacy chain.
with recursive
base as (
  select p.user_id, p.id, p.legacy, p.provider_start as ps, p.provider_end as pe, p.captured_at as cap, p.created_at as cr, f.paid_through as fl,
         bool_and(p.provider_start is not null and p.provider_end is not null and p.provider_end > p.provider_start and p.provider_start <= p.captured_at) over (partition by p.user_id) as use_cycles
    from public.payment_periods p
    left join public.entitlement_floors f on f.user_id = p.user_id and f.voided_at is null
   where p.status = 'valid' and p.user_id is not null
),
ranked as (
  select b.*,
         row_number() over (partition by user_id order by cap, cr, id) as rn_old,
         row_number() over (partition by user_id order by case when use_cycles then ps else cap end, cap, cr, id) as rn_new
    from base b
),
old_chain(user_id, rn, cur, lcur) as (
  select user_id, 0, max(fl), null::timestamptz from base group by user_id
  union all
  select c.user_id, c.rn + 1,
         case when r.fl is not null and r.legacy then c.cur else x.e end,
         case when r.fl is not null and r.legacy then x.e else c.lcur end
    from old_chain c
    join ranked r on r.user_id = c.user_id and r.rn_old = c.rn + 1
   cross join lateral (select greatest(coalesce(r.ps, r.cap), coalesce(case when r.fl is not null and r.legacy then c.lcur else c.cur end, '-infinity'::timestamptz)) as s) a
   cross join lateral (select case when r.ps is not null and r.pe is not null and a.s = r.ps then r.pe else public.ccu_add_month(a.s) end as e) x
),
new_chain(user_id, rn, cur, lcur) as (
  select user_id, 0, max(fl), null::timestamptz from base group by user_id
  union all
  select c.user_id, c.rn + 1,
         case when r.fl is not null and r.legacy then c.cur else x.e end,
         case when r.fl is not null and r.legacy then x.e else c.lcur end
    from new_chain c
    join ranked r on r.user_id = c.user_id and r.rn_new = c.rn + 1
   cross join lateral (select greatest(coalesce(r.ps, r.cap), coalesce(case when r.fl is not null and r.legacy then c.lcur else c.cur end, '-infinity'::timestamptz)) as s) a
   cross join lateral (select case when r.ps is not null and r.pe is not null and a.s = r.ps then r.pe else public.ccu_add_month(a.s) end as e) x
),
cnt as (select user_id, count(*) as n_valid, count(*) filter (where ps is not null and pe is not null) as n_with_cycle from base group by user_id),
o as (select distinct on (user_id) user_id, cur from old_chain order by user_id, rn desc),
n as (select distinct on (user_id) user_id, cur from new_chain order by user_id, rn desc)
select cnt.user_id, cnt.n_valid, cnt.n_with_cycle,
       s.expiry_date as stored_expiry, o.cur as current_replay_expiry, n.cur as proposed_replay_expiry,
       n.cur - o.cur as change,
       case when o.cur is distinct from n.cur then 'WILL CHANGE at next sync'
            when s.expiry_date is distinct from o.cur then 'unchanged by F-G (stored value already differs from the replay)'
            else 'unchanged' end as verdict
  from cnt join o using (user_id) join n using (user_id)
  left join public.user_subscriptions s on s.user_id = cnt.user_id and s.platform = 'web'
 order by (o.cur is distinct from n.cur) desc, cnt.user_id;
