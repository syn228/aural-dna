-- Aural DNA, Phase 1: storage for the Vercel Functions API (frontend/api).
--
-- Only the API talks to the database, with the server-only secret key
-- (service_role). Every table has row level security enabled and NO
-- policies, and anon/authenticated hold no privileges on the tables or
-- functions, so the publishable (anon) key can read or write nothing.
--
-- Retention: analyses expire 30 days after creation. The API filters expired
-- rows on every read; public.purge_expired() deletes them (and old
-- rate-limit/usage rows), scheduled daily with pg_cron when available.
--
-- Safe to re-run: every statement is idempotent.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- Genre tags per artist, shared by all users (an artist's genres are not
-- personal data). Refreshed by the API after 90 days.
create table if not exists public.artist_tags (
  artist_key text primary key check (char_length(artist_key) between 1 and 200),
  tags       text[] not null default '{}',
  source     text not null check (source in ('lastfm', 'llm', 'manual')),
  updated_at timestamptz not null default now()
);

-- One saved analysis: track/artist names, genres, map coordinates, clusters
-- for k = 3..8 (payload) and archetype labels per k (labels). owner_hmac is
-- an HMAC (keyed with SESSION_SECRET) of the owner's Spotify user id, so a
-- returning user can find their latest analysis; it is never sent to clients.
create table if not exists public.analyses (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days',
  source     text not null check (source ~ '^[a-z_]{1,32}$'),
  owner_hmac text check (owner_hmac is null or char_length(owner_hmac) between 16 and 128),
  payload    jsonb not null,
  labels     jsonb not null default '{}'::jsonb check (jsonb_typeof(labels) = 'object')
);

-- Size caps (named, added separately so a re-run also adds them to a table
-- created by an earlier version of this file). The API accepts at most
-- 448 KiB of payload JSON (jsonb takes a few dozen KiB more) and keeps the
-- merged labels under 48 KiB of JSON; these are the hard stops behind that.
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.analyses'::regclass and conname = 'analyses_payload_size') then
    alter table public.analyses add constraint analyses_payload_size
      check (jsonb_typeof(payload) = 'object' and pg_column_size(payload) < 524288);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.analyses'::regclass and conname = 'analyses_labels_size') then
    alter table public.analyses add constraint analyses_labels_size check (pg_column_size(labels) < 65536);
  end if;
end;
$$;

create index if not exists analyses_owner_latest_idx
  on public.analyses (owner_hmac, created_at desc) where owner_hmac is not null;
create index if not exists analyses_expires_at_idx on public.analyses (expires_at);

-- Fixed-window request counters (keys are HMACs of session owners / IPs).
create table if not exists public.rate_limits (
  key          text not null check (char_length(key) <= 200),
  window_start timestamptz not null,
  hits         integer not null default 0,
  primary key (key, window_start)
);

create index if not exists rate_limits_window_start_idx on public.rate_limits (window_start);

-- Global LLM calls per UTC day, for the LLM_DAILY_CAP spend cap.
create table if not exists public.llm_usage (
  day   date primary key,
  calls integer not null default 0 check (calls >= 0)
);

-- LLM calls per session owner (a prefix of the owner HMAC) per UTC day, for
-- the LLM_USER_DAILY_CAP cap.
create table if not exists public.llm_owner_usage (
  day       date not null,
  owner_key text not null check (char_length(owner_key) between 1 and 128),
  calls     integer not null default 0 check (calls >= 0),
  primary key (day, owner_key)
);

-- ---------------------------------------------------------------------------
-- Functions (called by the API through PostgREST RPC)
-- ---------------------------------------------------------------------------

-- Artist tags for a list of keys (a JSON body instead of a long ?in.() URL).
create or replace function public.get_artist_tags(p_keys text[])
returns setof public.artist_tags
language sql
stable
set search_path = ''
as $$
  select * from public.artist_tags where artist_key = any (p_keys);
$$;

-- Merge one k's labels (per cluster) into an unexpired analysis.
create or replace function public.merge_analysis_labels(p_id uuid, p_k text, p_labels jsonb)
returns boolean
language sql
set search_path = ''
as $$
  with updated as (
    update public.analyses a
       set labels = a.labels || jsonb_build_object(p_k, coalesce(a.labels -> p_k, '{}'::jsonb) || p_labels),
           updated_at = now()
     where a.id = p_id
       and a.expires_at > now()
       and jsonb_typeof(p_labels) = 'object'
    returning 1
  )
  select exists (select 1 from updated);
$$;

-- Count p_cost hits for every key of p_keys (each against its own limit in
-- p_limits) in the current fixed window of p_window_seconds, all or
-- nothing: unless every key stays within its limit, no key is counted (so a
-- user over their own limit does not use up the budget of everyone sharing
-- their IP). The counters are locked in key order (concurrent calls with
-- overlapping keys queue instead of deadlocking) before any is checked.
-- hit_counts follows the order of p_keys. (Earlier drafts counted one key
-- per call: drop those signatures.)
drop function if exists public.rate_limit_hit(text, integer, integer);
drop function if exists public.rate_limit_hit(text, integer, integer, integer);
create or replace function public.rate_limit_hit(p_keys text[], p_limits integer[], p_window_seconds integer, p_cost integer default 1)
returns table (allowed boolean, hit_counts integer[], retry_after_s integer)
language plpgsql
set search_path = ''
as $$
declare
  v_now    timestamptz := now();
  v_n      integer := coalesce(cardinality(p_keys), 0);
  v_window timestamptz;
  v_hits   integer[];
  v_key    text;
  v_count  integer;
begin
  if v_n < 1 or v_n > 8 or v_n <> coalesce(cardinality(p_limits), 0)
     or array_position(p_keys, null) is not null or array_position(p_limits, null) is not null
     or exists (select 1 from unnest(p_limits) l where l < 0)
     or (select count(distinct k) from unnest(p_keys) k) <> v_n
     or p_window_seconds is null or p_window_seconds < 1 or p_cost is null or p_cost < 1 then
    raise exception 'invalid rate limit arguments';
  end if;
  v_window := to_timestamp(floor(extract(epoch from v_now) / p_window_seconds) * p_window_seconds);

  -- Lock (creating if needed) and read every counter, in key order
  v_hits := array_fill(0, array[v_n]);
  for v_key in select k from unnest(p_keys) k order by k collate "C" loop
    insert into public.rate_limits as r (key, window_start, hits)
    values (v_key, v_window, 0)
    on conflict (key, window_start) do update set hits = r.hits
    returning r.hits into v_count;
    v_hits[array_position(p_keys, v_key)] := v_count;
  end loop;

  allowed := not exists (select 1 from unnest(v_hits, p_limits) c(hits, lim) where c.hits + p_cost > c.lim);
  if allowed then
    update public.rate_limits r set hits = r.hits + p_cost
     where r.key = any (p_keys) and r.window_start = v_window;
    v_hits := array(select h + p_cost from unnest(v_hits) with ordinality u(h, i) order by i);
  end if;
  hit_counts := v_hits;
  retry_after_s := greatest(1, ceil(extract(epoch from (v_window + make_interval(secs => p_window_seconds) - v_now)))::integer);
  return next;
end;
$$;

-- Take p_calls LLM calls from today's (UTC) global budget of p_cap and, when
-- p_owner is given, from that owner's budget of p_owner_cap: both or neither.
-- The owner's row and then the day's row are locked (always in that order,
-- so concurrent calls queue instead of deadlocking) before either is
-- checked, so parallel calls can never take more than a cap. denied_by says
-- which cap refused. (An earlier draft had only p_calls and p_cap: drop it.)
drop function if exists public.llm_consume(integer, integer);
create or replace function public.llm_consume(p_calls integer, p_cap integer, p_owner text default null, p_owner_cap integer default null)
returns table (allowed boolean, used_calls integer, owner_calls integer, denied_by text)
language plpgsql
set search_path = ''
as $$
declare
  v_day   date := (now() at time zone 'utc')::date;
  v_used  integer;
  v_owner integer;
begin
  if p_calls is null or p_calls < 1 or p_cap is null or p_cap < 0
     or (p_owner is not null and (p_owner_cap is null or p_owner_cap < 0)) then
    raise exception 'invalid llm_consume arguments';
  end if;

  -- Lock (creating if needed) and read both counters
  if p_owner is not null then
    insert into public.llm_owner_usage as o (day, owner_key, calls)
    values (v_day, p_owner, 0)
    on conflict (day, owner_key) do update set calls = o.calls
    returning o.calls into v_owner;
  end if;
  insert into public.llm_usage as u (day, calls)
  values (v_day, 0)
  on conflict (day) do update set calls = u.calls
  returning u.calls into v_used;

  if p_owner is not null and v_owner + p_calls > p_owner_cap then
    allowed := false;
    denied_by := 'owner';
  elsif v_used + p_calls > p_cap then
    allowed := false;
    denied_by := 'global';
  else
    update public.llm_usage u set calls = u.calls + p_calls where u.day = v_day returning u.calls into v_used;
    if p_owner is not null then
      update public.llm_owner_usage o set calls = o.calls + p_calls
       where o.day = v_day and o.owner_key = p_owner
      returning o.calls into v_owner;
    end if;
    allowed := true;
  end if;
  used_calls := v_used;
  owner_calls := v_owner;
  return next;
end;
$$;

-- Retention: expired analyses, rate-limit windows older than two days,
-- global LLM usage older than 90 days and per-owner usage older than two.
create or replace function public.purge_expired()
returns void
language sql
set search_path = ''
as $$
  delete from public.analyses where expires_at <= now();
  delete from public.rate_limits where window_start < now() - interval '2 days';
  delete from public.llm_usage where day < (now() at time zone 'utc')::date - 90;
  delete from public.llm_owner_usage where day < (now() at time zone 'utc')::date - 2;
$$;

-- ---------------------------------------------------------------------------
-- Access: RLS on with no policies; nothing for anon/authenticated
-- ---------------------------------------------------------------------------

alter table public.artist_tags enable row level security;
alter table public.analyses    enable row level security;
alter table public.rate_limits enable row level security;
alter table public.llm_usage   enable row level security;
alter table public.llm_owner_usage enable row level security;

-- Supabase's default privileges grant new tables and functions in public to
-- anon and authenticated; take that back (RLS alone would already block rows).
do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on table public.artist_tags, public.analyses, public.rate_limits, public.llm_usage, public.llm_owner_usage from %I', r);
    end if;
  end loop;
end;
$$;

revoke all on function public.get_artist_tags(text[]) from public;
revoke all on function public.merge_analysis_labels(uuid, text, jsonb) from public;
revoke all on function public.rate_limit_hit(text[], integer[], integer, integer) from public;
revoke all on function public.llm_consume(integer, integer, text, integer) from public;
revoke all on function public.purge_expired() from public;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function public.get_artist_tags(text[]) from %I', r);
      execute format('revoke all on function public.merge_analysis_labels(uuid, text, jsonb) from %I', r);
      execute format('revoke all on function public.rate_limit_hit(text[], integer[], integer, integer) from %I', r);
      execute format('revoke all on function public.llm_consume(integer, integer, text, integer) from %I', r);
      execute format('revoke all on function public.purge_expired() from %I', r);
    end if;
  end loop;

  -- The API's role (service_role bypasses RLS on Supabase).
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on table public.artist_tags, public.analyses, public.rate_limits, public.llm_usage, public.llm_owner_usage to service_role;
    grant execute on function public.get_artist_tags(text[]) to service_role;
    grant execute on function public.merge_analysis_labels(uuid, text, jsonb) to service_role;
    grant execute on function public.rate_limit_hit(text[], integer[], integer, integer) to service_role;
    grant execute on function public.llm_consume(integer, integer, text, integer) to service_role;
    grant execute on function public.purge_expired() to service_role;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Daily purge with pg_cron (Supabase ships it; skipped where unavailable)
-- ---------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    -- cron.schedule with a job name replaces an existing job of that name
    perform cron.schedule('aural-dna-purge-expired', '17 3 * * *', 'select public.purge_expired()');
  else
    raise notice 'pg_cron is not available: expired analyses are still filtered on read; run public.purge_expired() periodically';
  end if;
end;
$$;
