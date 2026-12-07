-- Rollback of ccu-search-path-fix.sql: puts both functions back to no function-level search_path setting (exactly the baseline). Bodies, owner and ACL are not touched.
-- Guard: refuses unless each function currently carries exactly the target setting (so it cannot undo something else).
begin;
do $$
declare f text;
begin
  foreach f in array array['public.ccu_lock_user(uuid)', 'public.ccu_add_month(timestamptz)'] loop
    if to_regprocedure(f) is null then raise exception 'ccu: % does not exist; nothing was changed', f; end if;
    if (select proconfig from pg_proc where oid = to_regprocedure(f)) is distinct from array['search_path=pg_catalog, pg_temp'] then raise exception 'ccu: % does not carry the search_path set by the fix; nothing was changed', f; end if;
  end loop;
end $$;
alter function public.ccu_lock_user(uuid) reset search_path;
alter function public.ccu_add_month(timestamptz) reset search_path;
commit;
