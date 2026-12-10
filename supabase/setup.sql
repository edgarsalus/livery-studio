-- Livery Studio team library: run this once in Supabase > SQL Editor > New query > Run.
-- Anyone with the web page link can open, edit and save projects (no logins).
-- Nothing can be erased from the page: saves are kept as versions and deleted projects go to a trash.

create table if not exists public.projects (
  id text primary key,
  name text not null default 'Untitled',
  author text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by text,
  path text not null,
  bytes bigint,
  thumb text,
  car text,
  concepts jsonb not null default '[]',
  deleted_at timestamptz
);

create table if not exists public.project_versions (
  id bigint generated always as identity primary key,
  project_id text not null references public.projects(id),
  name text,
  path text not null,
  thumb text,
  bytes bigint,
  saved_by text,
  saved_at timestamptz not null default now()
);
create index if not exists project_versions_project on public.project_versions (project_id, saved_at desc);

create table if not exists public.sponsors (
  id text primary key,
  name text not null,
  mime text,
  path text not null,
  added_by text,
  by_ai boolean not null default false,
  added_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table if not exists public.locks (
  project_id text primary key,
  holder text not null,
  by_name text,
  until timestamptz not null
);

alter table public.projects enable row level security;
alter table public.project_versions enable row level security;
alter table public.sponsors enable row level security;
alter table public.locks enable row level security;

-- Open to the page (anon key): read, add and change; no hard deletes except edit warnings.
drop policy if exists "team read" on public.projects;
drop policy if exists "team add" on public.projects;
drop policy if exists "team change" on public.projects;
create policy "team read" on public.projects for select to anon using (true);
create policy "team add" on public.projects for insert to anon with check (true);
create policy "team change" on public.projects for update to anon using (true) with check (true);

drop policy if exists "team read" on public.project_versions;
drop policy if exists "team add" on public.project_versions;
create policy "team read" on public.project_versions for select to anon using (true);
create policy "team add" on public.project_versions for insert to anon with check (true);

drop policy if exists "team read" on public.sponsors;
drop policy if exists "team add" on public.sponsors;
drop policy if exists "team change" on public.sponsors;
create policy "team read" on public.sponsors for select to anon using (true);
create policy "team add" on public.sponsors for insert to anon with check (true);
create policy "team change" on public.sponsors for update to anon using (true) with check (true);

drop policy if exists "team locks" on public.locks;
create policy "team locks" on public.locks for all to anon using (true) with check (true);

-- Table access for the page (newer Supabase projects no longer grant this automatically).
grant usage on schema public to anon;
grant select, insert, update on public.projects to anon;
grant select, insert on public.project_versions to anon;
grant select, insert, update on public.sponsors to anon;
grant select, insert, update, delete on public.locks to anon;
grant usage, select on all sequences in schema public to anon;
notify pgrst, 'reload schema';

-- File storage: a public bucket. The page can upload new files and read them, never overwrite or delete.
insert into storage.buckets (id, name, public, file_size_limit)
values ('livery', 'livery', true, 52428800)
on conflict (id) do update set public = true, file_size_limit = 52428800;

drop policy if exists "livery read" on storage.objects;
drop policy if exists "livery upload" on storage.objects;
create policy "livery read" on storage.objects for select to anon using (bucket_id = 'livery');
create policy "livery upload" on storage.objects for insert to anon with check (bucket_id = 'livery');
