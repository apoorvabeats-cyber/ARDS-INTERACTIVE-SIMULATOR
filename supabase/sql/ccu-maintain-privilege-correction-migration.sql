-- =====================================================================================================
-- CCU - MAINTAIN privilege correction (PostgreSQL 17+)
--
-- WHY: PostgreSQL 17 added the MAINTAIN table privilege (VACUUM, ANALYZE, REINDEX, CLUSTER,
-- REFRESH MATERIALIZED VIEW, LOCK TABLE). Supabase's default privileges grant it (with the other
-- table privileges) to anon, authenticated and service_role on every new table in public.
-- ccu-access-migration.sql removes authenticated's write privileges with
--   revoke insert, update, delete, truncate, references, trigger ... from authenticated
-- which does NOT list MAINTAIN, so authenticated kept it on five tables (verified on the staging
-- project: relacl shows authenticated=rm). The intent for these tables is SELECT only.
--
-- WHAT: revokes MAINTAIN, from the role authenticated only, on exactly these five tables:
--   public.ccu_config, public.beta_access, public.user_trials,
--   public.user_subscriptions, public.payment_transactions
-- It changes nothing else: SELECT for authenticated, every service_role privilege, anon, table
-- ownership, RLS state, RLS policies, functions, triggers, indexes and all data are untouched.
-- It creates, drops and alters no object, and deletes no row.
--
-- WHEN: after the beta_access baseline and ccu-access-migration.sql (the five tables must exist; the
-- statement fails with "relation does not exist" otherwise and changes nothing). It does not depend on
-- any later file, and later files do not re-grant MAINTAIN on these five tables, so it may run right
-- after ccu-access-migration.sql (recommended) or at any later point in the chain.
--
-- REQUIRES PostgreSQL 17 or newer. On an older version "maintain" is a syntax error and the whole
-- statement fails without changing anything (there is nothing to revoke there).
--
-- IDEMPOTENT: revoking a privilege that is not held is a no-op, so running it twice is harmless.
--
-- ROLLBACK (only if ever wanted; not needed for any function of the product):
--   grant maintain on table public.ccu_config, public.beta_access, public.user_trials,
--     public.user_subscriptions, public.payment_transactions to authenticated;
-- =====================================================================================================

revoke maintain on table
  public.ccu_config,
  public.beta_access,
  public.user_trials,
  public.user_subscriptions,
  public.payment_transactions
from authenticated;
