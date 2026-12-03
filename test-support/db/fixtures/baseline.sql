-- Reduced fixture of the production schema, for local tests only.
-- Shape verified read-only against the live DB on 3 Dec 2026:
--  messages columns, unique (project_id, message_id), sources unique (project_id, remote_jid),
--  RLS on messages/projects keyed by projects.user_id = auth.uid().
-- Supabase roles and auth.uid() are stubbed the way Supabase defines them.

-- Roles are cluster-wide, so create them only once per throwaway cluster.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;

create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;

-- Supabase grants table privileges to these roles by default; RLS is what gates them.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  name text not null default 'p',
  created_at timestamptz not null default now()
);
alter table public.projects enable row level security;
create policy users_own_projects on public.projects for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

create table public.sources (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade not null,
  remote_jid text not null,
  name text,
  type text not null check (type in ('group', 'dm')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, remote_jid)
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade,
  sender text,
  message text,
  "timestamp" text,
  processed boolean default false,
  created_at timestamptz not null default now(),
  conversation_id uuid,
  reply_to_id uuid,
  source_id uuid references public.sources(id) on delete set null,
  receiving_session_id text,
  remote_jid text,
  message_id text,
  occurred_at timestamptz,
  constraint messages_project_id_message_id_key unique (project_id, message_id)
);
alter table public.messages enable row level security;
create policy users_own_messages on public.messages for all to authenticated
  using (project_id in (select id from public.projects where auth.uid() = user_id));
