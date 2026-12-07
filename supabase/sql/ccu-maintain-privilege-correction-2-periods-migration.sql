-- =====================================================================================================
-- CCU - MAINTAIN privilege correction, part 2 (PostgreSQL 17+)   *** NOT APPLIED ANYWHERE ***
--
-- Follow-up to ccu-maintain-privilege-correction-migration.sql (part 1, five tables). Same cause, same fix:
-- ccu-payment-integrity-migration.sql removes authenticated's write privileges on these two tables with
--   revoke insert, update, delete, truncate, references, trigger ... from authenticated
-- which does not list MAINTAIN (PostgreSQL 17), so authenticated keeps it from Supabase's default privileges.
-- The intent for both tables is SELECT only.
--
-- WHAT: revokes MAINTAIN, from the role authenticated only, on exactly these two tables:
--   public.payment_periods, public.store_periods
-- Nothing else changes: SELECT for authenticated, service_role, anon, ownership, RLS, policies, functions,
-- triggers, indexes and all data are untouched. No object is created, dropped or altered; no row is touched.
--
-- WHEN: only AFTER ccu-payment-integrity-migration.sql (which creates both tables). Without it the statement
-- fails with "relation does not exist" and changes nothing. It is independent of part 1 (either order) and
-- of the later files, none of which re-grant MAINTAIN. Recommended position: right after the payment-integrity file.
--
-- REQUIRES PostgreSQL 17 or newer ("maintain" is a syntax error before 17; nothing changes then).
-- IDEMPOTENT: revoking a privilege that is not held is a no-op.
--
-- ROLLBACK (only if ever wanted):
--   grant maintain on table public.payment_periods, public.store_periods to authenticated;
-- =====================================================================================================

revoke maintain on table
  public.payment_periods,
  public.store_periods
from authenticated;
