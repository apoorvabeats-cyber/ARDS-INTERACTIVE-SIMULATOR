-- =====================================================================================================
-- CCU - least-privilege grants for service_role (the server key)                    *** NOT APPLIED ANYWHERE ***
--
-- WHY: every ccu_* SQL function is SECURITY INVOKER, so the Edge Functions run them with service_role's own table privileges, and the
-- functions read and write the tables directly as service_role too. Production's default privileges (pg_default_acl, read 8 Dec 2026) give
-- service_role on every new public table ONLY TRUNCATE, REFERENCES, TRIGGER and MAINTAIN ("Dxtm") and nothing on new sequences. The earlier
-- migrations assumed Supabase's historic defaults (everything granted) and never grant service_role anything. After prod_01..prod_11 the
-- server key therefore has no SELECT, INSERT or UPDATE on any of the new tables; the first payment, trial or admin call would fail with
-- "permission denied for table ...". (Staging has the historic defaults, so it never showed this.)
--
-- WHAT: for each server-only table, service_role keeps exactly the privileges the server code uses, and loses the ones it never uses:
-- TRUNCATE, REFERENCES, TRIGGER and MAINTAIN (default grants) on every table and view, and anything not listed below. Declarative: each
-- table is "revoke all ... from service_role" followed by the grants, so the end state does not depend on the state before it.
-- The matrix below was DERIVED, not guessed: the whole database suite (316 tests) was run with every function call made AS service_role on a
-- database whose privileges equal production's, starting from no grants; each privilege was removed everywhere and put back only on the
-- tables whose tests were then denied (tests/db/service-role-grants.test.mjs holds the result and proves it; README in tests/db).
-- Tables and privileges the Edge Function code uses directly (not through a SQL function) are added from the code and tested one by one.
--
--   table                              privileges for service_role     used by
--   access_audit_log                   select, insert                  audit trail: every admin/payment action is written (ccu_audit, Edge Functions); the admin audit list reads it (ccu_audit_recent)
--   auto_renew_consents                select, insert, update          auto-renew consent records (ccu_begin_checkout inserts, ccu_attach_checkout updates)
--   beta_access                        select, update, delete          beta approval: read for sign-in checks, status changes by the admin functions, deleted with the account (delete-account); rows are created by the sign-up trigger, not by the server key
--   ccu_config                         select, update (6 beta columns + updated_by) settings read by every function; the admin changes ONLY the beta programme fields (the price and plan columns are changed by the database owner through plan versions, never here)
--   ccu_deployment                     select                          store mode (staging/production) read by the payment and store functions; changed only by the database owner
--   ccu_legacy_payment_snapshot        select                          read through ccu_migration_report (security_invoker view)
--   ccu_legacy_subscription_snapshot   select                          read through ccu_migration_report (security_invoker view)
--   ccu_plan_versions                  select                          active plan and price (ccu_active_plan, ccu_begin_checkout)
--   entitlement_floors                 select, update                  paid-through floor kept by settlement and reversals
--   payment_dispute_events             select, insert, update          dispute event log
--   payment_disputes                   select, insert, update          disputes
--   payment_events                     select, insert, update          webhook idempotency ledger (ccu_event_claim; payio finish/fail)
--   payment_mandate_events             select, insert                  mandate event log (append only)
--   payment_mandates                   select, insert, update          auto-renew mandates
--   payment_periods                    select, insert, update          paid periods (settlement, reversals; get-receipt reads)
--   payment_reversals                  select, insert, update          refunds and reversals
--   payment_transactions               select, insert, update          payments (settlement; history, status, receipt and admin reads)
--   store_env_rejections               select, insert                  store orders refused for their environment (append only)
--   store_pending_events               select, insert, update          store notices waiting for their purchase
--   store_periods                      select, insert, update          store paid periods
--   trial_email_ledger                 select, insert, update          trial seconds per e-mail hash (upsert by trial and delete-account)
--   user_subscriptions                 select, insert, update          subscriptions (settlement, reversals; every entitlement read)
--   user_trials                        select, insert, update          trial state (start, heartbeat, pause)
--   ccu_migration_meta                 (none)                          not used by any function or Edge Function
--   ccu_migration_report (view)        select                          admin migration report (admin-access)
--   auto_renew_consent_status (view)   (none)                          not used by any function or Edge Function
--   sequences                          (none)                          identity columns need no sequence privilege: inserts into access_audit_log and payment_mandate_events work without any
--
-- NOT TOUCHED: anon, authenticated and PUBLIC (their privileges are exactly as before); table owners, RLS state and policies; functions and
-- their EXECUTE grants; any row of data. It creates and drops no object. (A second, separate file, ccu-service-role-auth-email.sql, lets
-- ccu_mandate_report read e-mail addresses from auth.users; it is a different schema and is decided separately.)
--
-- WHEN: after ccu-search-path-fix.sql (prod_11) and before any Edge Function that touches these tables is deployed.
-- IDEMPOTENT: yes (revoke-all then grant; running it twice leaves identical ACLs).
-- ROLLBACK: ccu-service-role-grants-rollback.sql restores the exact previous ACLs (service_role back to the default TRUNCATE/REFERENCES/
--   TRIGGER/MAINTAIN, beta_access back to SELECT/UPDATE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN). It is not needed by any function of the product.
-- =====================================================================================================

revoke all on table public.access_audit_log from service_role;
grant select, insert on table public.access_audit_log to service_role;
revoke all on table public.auto_renew_consents from service_role;
grant select, insert, update on table public.auto_renew_consents to service_role;
revoke all on table public.beta_access from service_role;
grant select, update, delete on table public.beta_access to service_role;
revoke all on table public.ccu_config from service_role;
grant select on table public.ccu_config to service_role;
grant update (beta_program_active, beta_access_mode, beta_start_date, beta_end_date, beta_shutdown_message, beta_shutdown_effective_at, updated_by) on table public.ccu_config to service_role;
revoke all on table public.ccu_deployment from service_role;
grant select on table public.ccu_deployment to service_role;
revoke all on table public.ccu_legacy_payment_snapshot from service_role;
grant select on table public.ccu_legacy_payment_snapshot to service_role;
revoke all on table public.ccu_legacy_subscription_snapshot from service_role;
grant select on table public.ccu_legacy_subscription_snapshot to service_role;
revoke all on table public.ccu_migration_meta from service_role;
revoke all on table public.ccu_plan_versions from service_role;
grant select on table public.ccu_plan_versions to service_role;
revoke all on table public.entitlement_floors from service_role;
grant select, update on table public.entitlement_floors to service_role;
revoke all on table public.payment_dispute_events from service_role;
grant select, insert, update on table public.payment_dispute_events to service_role;
revoke all on table public.payment_disputes from service_role;
grant select, insert, update on table public.payment_disputes to service_role;
revoke all on table public.payment_events from service_role;
grant select, insert, update on table public.payment_events to service_role;
revoke all on table public.payment_mandate_events from service_role;
grant select, insert on table public.payment_mandate_events to service_role;
revoke all on table public.payment_mandates from service_role;
grant select, insert, update on table public.payment_mandates to service_role;
revoke all on table public.payment_periods from service_role;
grant select, insert, update on table public.payment_periods to service_role;
revoke all on table public.payment_reversals from service_role;
grant select, insert, update on table public.payment_reversals to service_role;
revoke all on table public.payment_transactions from service_role;
grant select, insert, update on table public.payment_transactions to service_role;
revoke all on table public.store_env_rejections from service_role;
grant select, insert on table public.store_env_rejections to service_role;
revoke all on table public.store_pending_events from service_role;
grant select, insert, update on table public.store_pending_events to service_role;
revoke all on table public.store_periods from service_role;
grant select, insert, update on table public.store_periods to service_role;
revoke all on table public.trial_email_ledger from service_role;
grant select, insert, update on table public.trial_email_ledger to service_role;
revoke all on table public.user_subscriptions from service_role;
grant select, insert, update on table public.user_subscriptions to service_role;
revoke all on table public.user_trials from service_role;
grant select, insert, update on table public.user_trials to service_role;
revoke all on table public.ccu_migration_report from service_role;
grant select on table public.ccu_migration_report to service_role;
revoke all on table public.auto_renew_consent_status from service_role;
revoke all on sequence public.access_audit_log_id_seq, public.payment_mandate_events_id_seq from service_role;
