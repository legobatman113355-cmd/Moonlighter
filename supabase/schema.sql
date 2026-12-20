-- Moonlighter cloud relay. Paste this whole file into the Supabase SQL editor and run it once.
-- The laptop only ever calls out to this database; nothing connects in to the laptop.
-- Everything is locked to the signed-in user with row-level security.

create table if not exists public.sessions (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users(id) on delete cascade,
  night_id      text,                                   -- the daemon's night id; one session per night or prompt
  title         text not null,
  kind          text not null check (kind in ('night', 'prompt')),
  status        text not null default 'running'
                check (status in ('queued', 'running', 'done', 'stopped', 'failed')),
  budget_tokens bigint not null default 0,
  tokens_used   bigint not null default 0,
  tasks_done    integer not null default 0,
  tasks_needs_you integer not null default 0,
  started_at    timestamptz not null default now(),
  ended_at      timestamptz,
  updated_at    timestamptz not null default now(),
  deleted_at    timestamptz,                            -- "delete" in the app sets this; the laptop never revives it
  unique (user_id, night_id)
);

create table if not exists public.events (
  id         bigint generated always as identity primary key,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  session_id uuid not null references public.sessions(id) on delete cascade,
  ts         timestamptz not null default now(),
  kind       text not null,                             -- step, outcome, note, budget, system
  task_id    text,
  text       text not null check (char_length(text) <= 2000)
);

create table if not exists public.commands (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  type       text not null check (type in ('prompt', 'topup', 'stop', 'instruction', 'approve', 'reject')),
  payload    jsonb not null default '{}'::jsonb,        -- prompt: {"text": "..."}; topup: {"tokens": 500000}
  status     text not null default 'pending' check (status in ('pending', 'taken', 'done', 'rejected')),
  note       text,                                      -- why a command was rejected, set by the laptop
  created_at timestamptz not null default now(),
  taken_at   timestamptz,
  check (char_length(payload::text) <= 4000)
);

-- A database that already has the table keeps its old check; widen it to the newer command types.
alter table public.commands drop constraint if exists commands_type_check;
alter table public.commands add constraint commands_type_check
  check (type in ('prompt', 'topup', 'stop', 'instruction', 'approve', 'reject'));

create index if not exists sessions_user_started on public.sessions (user_id, started_at desc);
create index if not exists events_session_ts on public.events (session_id, id);
create index if not exists commands_pending on public.commands (user_id, status, created_at);

alter table public.sessions enable row level security;
alter table public.events   enable row level security;
alter table public.commands enable row level security;

-- Only the signed-in owner can see or change their rows. The anonymous role gets nothing.
do $$
declare t text;
begin
  foreach t in array array['sessions', 'events', 'commands'] loop
    execute format('drop policy if exists owner_all on public.%I', t);
    execute format(
      'create policy owner_all on public.%I for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid())', t);
  end loop;
end $$;

revoke all on public.sessions, public.events, public.commands from anon;
