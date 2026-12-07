-- CCU finding: ccu_lock_user(uuid) and ccu_add_month(timestamptz) have no fixed search_path (Supabase linter: function_search_path_mutable).
-- Change: ALTER FUNCTION ... SET search_path = pg_catalog, pg_temp on exactly these two functions. Bodies, owner, ACL, volatility and security mode are NOT touched.
-- Both bodies use only pg_catalog objects (hashtextextended, pg_advisory_xact_lock, the text || operator, the timestamp + interval operator, ::text), so nothing else needs to be on the path.
-- Guard (nothing is changed unless all hold): both functions exist; each body hash equals the repository baseline; neither has a search_path other than the target; both are plain SQL, not SECURITY DEFINER.
-- Post-check (the transaction rolls back unless all hold): both now carry exactly the target path; owner, ACL and every other public function's ACL and settings are identical to before.
-- Safe to run twice (the second run changes nothing). Rollback: ccu-search-path-fix-rollback.sql.
begin;
do $$
declare
  fx constant text[] := array['public.ccu_lock_user(uuid)', 'public.ccu_add_month(timestamptz)'];
  want constant text[] := array['182689a4e27cdad763c6f442d72779e99b5102937168a5b4ac53bf2ed42303e4', 'eda5c8f93879f541516d373f575370d6a23d270295b38b9220ba135f673cd194'];   -- ccu_lock_user, ccu_add_month (baseline bodies, sha256 of prosrc)
  f text; p pg_proc%rowtype; i int := 0;
begin
  foreach f in array fx loop
    i := i + 1;
    p := null;
    select * into p from pg_proc where oid = to_regprocedure(f);
    if p.oid is null then raise exception 'ccu: % does not exist; nothing was changed', f; end if;
    if p.prolang <> (select oid from pg_language where lanname = 'sql') or p.prosecdef then raise exception 'ccu: % is not a plain SQL function; nothing was changed', f; end if;
    if encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') <> want[i] then raise exception 'ccu: % has a different body than the baseline; nothing was changed', f; end if;
    if p.proconfig is not null and p.proconfig <> array['search_path=pg_catalog, pg_temp'] then raise exception 'ccu: % already has other settings (%); nothing was changed', f, p.proconfig; end if;
  end loop;
end $$;

create temp table ccu_sp_before on commit drop as
  select p.oid, p.proowner, p.proacl::text acl, p.provolatile, p.prosecdef, p.prosrc, p.proconfig::text cfg, p.oid::regprocedure::text sig
    from pg_proc p where p.pronamespace = 'public'::regnamespace;

alter function public.ccu_lock_user(uuid) set search_path = pg_catalog, pg_temp;
alter function public.ccu_add_month(timestamptz) set search_path = pg_catalog, pg_temp;

do $$
declare bad text;
begin
  select string_agg(a.sig, ', ') into bad from ccu_sp_before a join pg_proc p on p.oid = a.oid
   where p.proowner is distinct from a.proowner or p.proacl::text is distinct from a.acl or p.provolatile <> a.provolatile or p.prosecdef <> a.prosecdef or p.prosrc <> a.prosrc
      or (a.oid not in (to_regprocedure('public.ccu_lock_user(uuid)'), to_regprocedure('public.ccu_add_month(timestamptz)')) and p.proconfig::text is distinct from a.cfg);
  if bad is not null then raise exception 'ccu: unexpected change to %; rolled back', bad; end if;
  if (select count(*) from pg_proc where oid in (to_regprocedure('public.ccu_lock_user(uuid)'), to_regprocedure('public.ccu_add_month(timestamptz)')) and proconfig = array['search_path=pg_catalog, pg_temp']) <> 2 then
    raise exception 'ccu: search_path was not set on both functions; rolled back';
  end if;
end $$;
commit;
