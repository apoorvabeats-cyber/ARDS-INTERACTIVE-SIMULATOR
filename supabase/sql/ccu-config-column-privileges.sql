-- CCU finding F-B (PROPOSAL, not applied anywhere, not committed): a signed-in browser must not be able to read ccu_config.updated_by.
-- Before: authenticated holds table-level SELECT on public.ccu_config and the policy ccu_config_read is "using (true)", so any signed-in user can read EVERY column, including updated_by,
--         which the admin Edge Function fills with the administrator's e-mail address.
-- After:  authenticated holds SELECT only on the listed columns (everything except updated_by). The policy, the other privileges and every row are unchanged.
-- Why this is safe: the only browser read of ccu_config is critical-care-universe/auth/access.js (beta_shutdown_message, beta_shutdown_effective_at, beta_end_date). Every Edge Function reads and
--         writes it with the service role, which is not affected by column privileges.
-- Explicit column list, on purpose: a column added later is NOT readable by browsers until someone grants it. If any listed column does not exist this fails (nothing is changed).
-- Run AFTER ccu-access-migration.sql. Safe to run twice. Rollback: grant select on public.ccu_config to authenticated;
-- Every route is closed, not only the one granted today: a SELECT held through PUBLIC (every role inherits it) or through anon would still expose updated_by, and revoking a table-level
--         privilege also revokes any column-level privilege of the same kind, so one REVOKE per grantee clears both.
begin;
revoke all on public.ccu_config from public, anon;
revoke select on public.ccu_config from authenticated;
grant select (id, beta_program_active, beta_access_mode, beta_start_date, beta_end_date, beta_shutdown_message, beta_shutdown_effective_at,
              plan_id, plan_price_paise, plan_currency, plan_period_days, trial_seconds, grace_days, updated_at)
  on public.ccu_config to authenticated;
commit;
