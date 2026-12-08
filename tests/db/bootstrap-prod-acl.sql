-- PRODUCTION'S PRIVILEGE BASELINE (project ruuvtmdabnmutxxqgfkj, read from pg_default_acl and relacl on 8 Dec 2026).
-- Staging and the older tests assume Supabase's historic defaults (service_role holds every privilege on every new object).
-- Production does not: objects created by postgres in public get only these defaults, and the pre-existing beta_access has the ACL below.
-- Used only when CCU_PROD_ACL=1. Runs after bootstrap.sql and before every migration, as the migrations were applied in production.
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant truncate, references, trigger, maintain on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke execute on functions from public, anon, authenticated, service_role;
-- beta_access existed before the migrations; production shows {postgres=arwdDxtm, authenticated=r, service_role=rwDxtm} after the chain
-- (before beta-access-hardening it was read for authenticated and read/update/truncate/references/trigger/maintain for service_role).
revoke all on public.beta_access from anon, authenticated, service_role;
grant select on public.beta_access to authenticated;
grant select, update, truncate, references, trigger, maintain on public.beta_access to service_role;

-- auth schema as in production: service_role may enter the schema (USAGE) but has NO privilege on auth.users (supabase_auth_admin owns it;
-- the only other holders are dashboard_user and postgres). Staging is the same. So an SQL function that reads auth.users as service_role is denied.
grant usage on schema auth to anon, authenticated, service_role;
revoke all on auth.users from anon, authenticated, service_role;
