-- Livery Studio team features: pinned comments, "who's viewing", and team votes.
-- Run this once in Supabase > SQL Editor > New query > Run (after setup.sql). Safe to run again.
-- Until it has run, the web page simply hides these features.

-- Comments pinned to a spot on the car (replies point at their thread's first comment).
create table if not exists public.comments (
  id text primary key,
  project_id text not null references public.projects(id),
  parent_id text,
  author text,
  body text not null,
  pos jsonb,            -- {x,y,z,nx,ny,nz} on the car, metres; null for replies
  part text,
  concept text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by text,
  deleted_at timestamptz
);
create index if not exists comments_project on public.comments (project_id, created_at);

-- Who has which project open right now (each open tab sends a heartbeat).
create table if not exists public.presence (
  tab text primary key,
  name text,
  project_id text,
  project_name text,
  seen_at timestamptz not null default now()
);

-- One vote per person per concept.
create table if not exists public.votes (
  project_id text not null references public.projects(id),
  concept text not null,
  voter text not null,
  created_at timestamptz not null default now(),
  primary key (project_id, concept, voter)
);

alter table public.comments enable row level security;
alter table public.presence enable row level security;
alter table public.votes enable row level security;

drop policy if exists "team read" on public.comments;
drop policy if exists "team add" on public.comments;
drop policy if exists "team change" on public.comments;
create policy "team read" on public.comments for select to anon using (true);
create policy "team add" on public.comments for insert to anon with check (true);
create policy "team change" on public.comments for update to anon using (true) with check (true);

drop policy if exists "team presence" on public.presence;
create policy "team presence" on public.presence for all to anon using (true) with check (true);

drop policy if exists "team votes" on public.votes;
create policy "team votes" on public.votes for all to anon using (true) with check (true);

grant usage on schema public to anon;
grant select, insert, update on public.comments to anon;
grant select, insert, update, delete on public.presence to anon;
grant select, insert, update, delete on public.votes to anon;
notify pgrst, 'reload schema';
