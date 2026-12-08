-- =====================================================================================================
-- CCU - let service_role read e-mail addresses from auth.users, for ONE function                *** NOT APPLIED ANYWHERE ***
--
-- WHY: public.ccu_mandate_report (SECURITY INVOKER, called by the admin "mandate report") shows each mandate's account e-mail by reading
-- auth.users. On production AND on staging service_role has no privilege on auth.users (only supabase_auth_admin, dashboard_user and
-- postgres do), so that report fails with "permission denied for table users". Found by running the functions as service_role.
-- WHAT: column-level SELECT on exactly auth.users (id, email) for service_role. Not password hashes, tokens, metadata or any other column;
-- no write privilege. postgres holds SELECT WITH GRANT OPTION on auth.users in production (checked read-only), so it can grant this.
-- It is a separate file because it changes the auth schema, not public: apply or skip it independently of ccu-service-role-grants.sql.
-- ROLLBACK: ccu-service-role-auth-email-rollback.sql.
-- =====================================================================================================

grant select (id, email) on table auth.users to service_role;
