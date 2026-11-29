-- LOCAL / CI TEST HARNESS ONLY. Emulates the pieces of Supabase the migrations depend on.
-- Never apply to a real Supabase project (it already has these roles and auth schema).
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key default gen_random_uuid());
grant usage on schema public to anon, authenticated, service_role;
grant usage on schema auth to service_role;

-- A hosted Supabase project grants service_role ALL (incl. TRUNCATE) on every table later created in public.
-- Emulate it so the tests prove that the migrations actually take those defaults away.
alter default privileges in schema public grant all on tables to service_role;
