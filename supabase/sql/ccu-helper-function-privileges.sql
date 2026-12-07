-- CCU finding F-C (PROPOSAL, not applied anywhere, not committed): five helper / trigger functions must not be callable by PUBLIC, anon or signed-in browsers.
-- Before: ccu_add_month, ccu_config_price_lock, ccu_consent_immutable, ccu_touch_updated_at and handle_new_user keep PostgreSQL's default EXECUTE for PUBLIC (and Supabase's for anon / authenticated).
-- After:  EXECUTE is removed from PUBLIC, anon and authenticated and given to service_role only (the owner keeps it). Nothing is dropped, replaced or rewritten.
-- Why this is safe: trigger functions are checked for EXECUTE when the trigger is CREATED, not when it fires, so the triggers keep firing for every writer (tests prove it, including an
--         auth.users insert by a role that has no EXECUTE on handle_new_user). ccu_add_month is called by the payment functions, which run as service_role, so service_role keeps EXECUTE.
-- Fails loudly (nothing is changed) if any of the five does not exist. Run AFTER ccu-payment-integrity-migration.sql and the beta baseline (handle_new_user). Safe to run twice.
-- Rollback: grant execute on function <name> to public;   (for each of the five)
do $$
declare f text;
begin
  foreach f in array array['public.ccu_add_month(timestamptz)', 'public.ccu_config_price_lock()', 'public.ccu_consent_immutable()', 'public.ccu_touch_updated_at()', 'public.handle_new_user()'] loop
    if to_regprocedure(f) is null then raise exception 'ccu: % does not exist; nothing was changed', f; end if;
  end loop;
  foreach f in array array['public.ccu_add_month(timestamptz)', 'public.ccu_config_price_lock()', 'public.ccu_consent_immutable()', 'public.ccu_touch_updated_at()', 'public.handle_new_user()'] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
