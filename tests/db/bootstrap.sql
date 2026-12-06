-- Test-only stand-ins for what Supabase provides (auth schema, roles, the beta_access table). The REAL migrations run on top of this, unchanged.
create schema if not exists auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text);
create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
end $$;
create table public.beta_access (user_id uuid primary key references auth.users(id) on delete cascade, email text, access_status text default 'pending', created_at timestamptz default now());
