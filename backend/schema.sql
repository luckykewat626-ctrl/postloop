-- PostLoop Production Postgres / Supabase Schema
-- Covers: Users, RBAC Roles, Saved Packs, Background Jobs, Waitlist Leads & RLS

create extension if not exists "pgcrypto";

create type user_role as enum ('free', 'pro', 'agency_admin');
create type job_status as enum ('queued', 'running', 'completed', 'failed');

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (char_length(email) <= 254),
  password_hash text not null, -- Argon2id recommended in production
  role user_role not null default 'free',
  created_at timestamptz not null default now()
);

create table if not exists content_packs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  topic text not null default '',
  voice text not null default 'creator',
  source_hash text not null,
  assets jsonb not null,
  liked_ids jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists idx_packs_user on content_packs(user_id, created_at desc);

create table if not exists jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  idempotency_key text,
  job_type text not null,
  status job_status not null default 'queued',
  attempts int not null default 0,
  payload jsonb not null,
  result jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);
create index if not exists idx_jobs_user_status on jobs(user_id, status, created_at desc);

create table if not exists waitlist_leads (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  plan text not null default 'pro',
  note text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists idx_waitlist_created on waitlist_leads(created_at desc);

-- Enable Row-Level Security (Supabase / Postgres RLS)
alter table content_packs enable row level security;
alter table jobs enable row level security;

create policy packs_owner_access on content_packs
  for all using (auth.uid() = user_id);

create policy jobs_owner_access on jobs
  for select using (auth.uid() = user_id);
