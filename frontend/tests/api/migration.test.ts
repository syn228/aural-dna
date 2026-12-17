/**
 * Applies supabase/migrations/*.sql to a real, throwaway Postgres set up
 * like Supabase (anon / authenticated / service_role roles and Supabase's
 * default privileges, which grant new tables and functions to anon), then
 * checks that RLS is on, nothing is granted to anon/authenticated, and the
 * SQL functions the API calls behave as repo/supabase.ts expects.
 * Skipped when no Postgres installation is found (see pg.ts).
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type PgServer, findPostgres, startPostgres } from './pg.ts'

const MIGRATIONS = join(import.meta.dirname, '../../../supabase/migrations')
const TABLES = ['artist_tags', 'analyses', 'rate_limits', 'llm_usage']
const FUNCTIONS = [
  'get_artist_tags(text[])',
  'merge_analysis_labels(uuid,text,jsonb)',
  'rate_limit_hit(text,integer,integer)',
  'llm_consume(integer,integer)',
  'purge_expired()',
]

// What a fresh Supabase project has before any migration
const SUPABASE_BOOTSTRAP = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
`

const bin = findPostgres()
const migrationSql = readdirSync(MIGRATIONS)
  .filter(f => f.endsWith('.sql'))
  .sort()
  .map(f => readFileSync(join(MIGRATIONS, f), 'utf8'))
  .join('\n')

describe.skipIf(!bin)('supabase migration (real Postgres)', () => {
  let pg: PgServer

  beforeAll(async () => {
    pg = await startPostgres(bin!)
    pg.sql(SUPABASE_BOOTSTRAP)
    pg.sql(migrationSql)
    pg.sql(migrationSql) // idempotent
  }, 60_000)

  afterAll(async () => {
    await pg?.stop()
  })

  it('enables row level security on every table, with no policies', () => {
    const rows = pg.sql(
      `select relname || ':' || relrowsecurity from pg_class
        where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname`,
    )
    expect(rows.split('\n').sort()).toEqual(TABLES.map(t => `${t}:true`).sort())
    expect(pg.sql(`select count(*) from pg_policies where schemaname = 'public'`)).toBe('0')
  })

  it('grants nothing on the tables or functions to anon or authenticated', () => {
    expect(
      pg.sql(`select count(*) from information_schema.role_table_grants
               where table_schema = 'public' and grantee in ('anon', 'authenticated', 'PUBLIC')`),
    ).toBe('0')
    for (const role of ['anon', 'authenticated']) {
      for (const fn of FUNCTIONS) {
        expect(pg.sql(`select has_function_privilege('${role}', 'public.${fn}', 'execute')`), `${role} ${fn}`).toBe('f')
      }
      for (const table of TABLES) {
        expect(pg.sql(`select has_table_privilege('${role}', 'public.${table}', 'select,insert,update,delete')`)).toBe('f')
      }
    }
    for (const fn of FUNCTIONS) {
      expect(pg.sql(`select has_function_privilege('service_role', 'public.${fn}', 'execute')`)).toBe('t')
    }
  })

  it('denies the anon role at the database, not just by policy', () => {
    expect(pg.sqlError('set role anon; select * from public.analyses;')).toMatch(/permission denied/)
    expect(pg.sqlError("set role anon; select * from public.rate_limit_hit('k', 60, 5);")).toMatch(/permission denied/)
    expect(pg.sqlError("set role authenticated; insert into public.artist_tags (artist_key, source) values ('x', 'llm');")).toMatch(
      /permission denied/,
    )
  })

  it('stores analyses with a random id and a 30-day expiry; merges labels per cluster', () => {
    const id = pg.sql(`set role service_role;
      insert into public.analyses (source, owner_hmac, payload) values ('spotify', repeat('a', 43), '{"version":1}') returning id;`)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(pg.sql(`select round(extract(epoch from expires_at - created_at) / 86400) from public.analyses where id = '${id}'`)).toBe('30')

    const merge = (k: string, labels: object) =>
      pg.sql(`set role service_role; select public.merge_analysis_labels('${id}', '${k}', '${JSON.stringify(labels)}');`)
    expect(merge('5', { 0: { label: 'A', description: 'a' } })).toBe('t')
    expect(merge('5', { 1: { label: 'B', description: 'b' } })).toBe('t')
    expect(merge('3', { 0: { label: 'C', description: 'c' } })).toBe('t')
    expect(JSON.parse(pg.sql(`select labels from public.analyses where id = '${id}'`))).toEqual({
      5: { 0: { label: 'A', description: 'a' }, 1: { label: 'B', description: 'b' } },
      3: { 0: { label: 'C', description: 'c' } },
    })
    // Not for expired or missing analyses
    pg.sql(`update public.analyses set expires_at = now() - interval '1 second' where id = '${id}'`)
    expect(merge('4', { 0: { label: 'D', description: 'd' } })).toBe('f')
    expect(pg.sql(`select public.merge_analysis_labels(gen_random_uuid(), '4', '{}')`)).toBe('f')
  })

  it('counts rate-limit hits per key and window', () => {
    const hit = (key: string) => pg.sql(`set role service_role; select allowed, hit_count, retry_after_s > 0 and retry_after_s <= 60 from public.rate_limit_hit('${key}', 60, 2);`)
    expect(hit('labels:s:one')).toBe('t|1|t')
    expect(hit('labels:s:one')).toBe('t|2|t')
    expect(hit('labels:s:one')).toBe('f|3|t')
    expect(hit('labels:s:two')).toBe('t|1|t')
    expect(pg.sqlError(`select * from public.rate_limit_hit('k', 0, 1)`)).toMatch(/invalid rate limit/)
  })

  it('takes LLM calls from a daily budget, all or nothing', () => {
    const take = (n: number, cap: number) => pg.sql(`set role service_role; select allowed, used_calls from public.llm_consume(${n}, ${cap});`)
    expect(take(3, 5)).toBe('t|3')
    expect(take(2, 5)).toBe('t|5')
    expect(take(1, 5)).toBe('f|5')
    expect(take(9, 5)).toBe('f|5')
    expect(take(1, 10)).toBe('t|6')
  })

  it('returns artist tags for a list of keys', () => {
    pg.sql(`set role service_role;
      insert into public.artist_tags (artist_key, tags, source) values ('björk', '{art pop,electronic}', 'lastfm'), ('a, "b" (c)', '{}', 'llm')
      on conflict (artist_key) do nothing;`)
    expect(pg.sql(`set role service_role; select artist_key || '=' || array_to_string(tags, '/') from public.get_artist_tags(array['björk', 'a, "b" (c)', 'nobody']) order by 1;`)).toBe(
      'a, "b" (c)=\nbjörk=art pop/electronic',
    )
    expect(pg.sqlError(`insert into public.artist_tags (artist_key, source) values ('x', 'spotify')`)).toMatch(/check constraint/)
  })

  it('purges expired analyses and old counters', () => {
    pg.sql(`insert into public.analyses (source, payload, expires_at) values ('spotify', '{}', now() - interval '1 day'), ('spotify', '{}', now() + interval '1 day');
            insert into public.rate_limits values ('old', now() - interval '3 days', 1);
            insert into public.llm_usage values (current_date - 120, 7);`)
    pg.sql('set role service_role; select public.purge_expired();')
    expect(pg.sql('select count(*) from public.analyses where expires_at <= now()')).toBe('0')
    expect(pg.sql('select count(*) from public.analyses')).not.toBe('0')
    expect(pg.sql(`select count(*) from public.rate_limits where key = 'old'`)).toBe('0')
    expect(pg.sql('select count(*) from public.llm_usage where day < current_date - 90')).toBe('0')
  })
})
