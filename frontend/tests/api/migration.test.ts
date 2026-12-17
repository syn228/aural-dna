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
import { MAX_PAYLOAD_JSON_BYTES } from '../../api/_lib/analysis.ts'
import { type PgServer, findPostgres, startPostgres } from './pg.ts'

const MIGRATIONS = join(import.meta.dirname, '../../../supabase/migrations')
const TABLES = ['artist_tags', 'analyses', 'rate_limits', 'llm_usage', 'llm_owner_usage']
const FUNCTIONS = [
  'get_artist_tags(text[])',
  'merge_analysis_labels(uuid,text,jsonb)',
  'rate_limit_hit(text[],integer[],integer,integer)',
  'llm_consume(integer,integer,text,integer)',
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
    expect(pg.sqlError("set role anon; select * from public.rate_limit_hit(array['k'], array[5], 60);")).toMatch(/permission denied/)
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

  it('caps the size of payloads and labels', () => {
    // The largest payload the API accepts (MAX_PAYLOAD_JSON_BYTES of JSON) fits
    const track = (i: number) => ({
      track_id: `t${i}`, track_name: 'n'.repeat(300), artist_name: 'a'.repeat(300),
      album_art_url: null, spotify_url: null, genres: Array.from({ length: 12 }, (_, g) => `genre ${g} `.padEnd(40, 'x')),
      time_ranges: ['short_term', 'medium_term', 'long_term'], x: 1.2345678901234567 * i, y: -9.876543210987654 * i,
    })
    const tracks = Array.from({ length: 300 }, (_, i) => track(i))
    const payload = {
      version: 1, tracks, explained_variance_pca: 0.87, ingest: {}, meta: {},
      clusters_by_k: Object.fromEntries([3, 4, 5, 6, 7, 8].map(k => [k, { n_clusters: k, assignments: tracks.map((_, i) => i % k) }])),
    }
    // Fill up to just under the API's limit with two-byte characters (300 characters still)
    const extra = Math.floor((MAX_PAYLOAD_JSON_BYTES - 1024 - Buffer.byteLength(JSON.stringify(payload))) / tracks.length)
    for (const t of tracks) t.artist_name = 'é'.repeat(extra) + 'a'.repeat(300 - extra)
    const text = JSON.stringify(payload)
    expect(Buffer.byteLength(text)).toBeGreaterThan(MAX_PAYLOAD_JSON_BYTES - 32 * 1024)
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_PAYLOAD_JSON_BYTES)
    const id = pg.sql(`set role service_role; insert into public.analyses (source, payload) values ('spotify', $j$${text}$j$) returning id;`)
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    // 512 KiB of jsonb is refused, as is a payload that is not an object
    expect(pg.sqlError(`insert into public.analyses (source, payload) values ('spotify', jsonb_build_object('x', repeat('x', 524288)))`)).toMatch(
      /analyses_payload_size/,
    )
    expect(pg.sqlError(`insert into public.analyses (source, payload) values ('spotify', '[]')`)).toMatch(/analyses_payload_size/)

    // Labels: merging past 64 KiB fails instead of growing without bound (here:
    // every count at the API's longest name and description, 3 bytes a character)
    const merge = (k: number) =>
      pg.sqlError(`set role service_role; select public.merge_analysis_labels('${id}', '${k}',
        (select jsonb_object_agg(i::text, jsonb_build_object('label', repeat('語', 80), 'description', repeat('語', 600)))
           from generate_series(0, ${k - 1}) i));`)
    for (const k of [3, 4, 5, 6, 7]) expect(merge(k), String(k)).toBeNull()
    expect(merge(8)).toMatch(/analyses_labels_size/)
    expect(Number(pg.sql(`select pg_column_size(labels) from public.analyses where id = '${id}'`))).toBeLessThan(65536)
  })

  it('counts rate-limit hits per key and window', () => {
    const hit = (key: string) =>
      pg.sql(`set role service_role; select allowed, hit_counts[1], retry_after_s > 0 and retry_after_s <= 60 from public.rate_limit_hit(array['${key}'], array[2], 60);`)
    expect(hit('labels:s:one')).toBe('t|1|t')
    expect(hit('labels:s:one')).toBe('t|2|t')
    // refused hits are not counted
    expect(hit('labels:s:one')).toBe('f|2|t')
    expect(hit('labels:s:one')).toBe('f|2|t')
    expect(hit('labels:s:two')).toBe('t|1|t')
    for (const bad of [
      "array['k'], array[1], 0", // window
      "array['k'], array[1], 60, 0", // cost
      "array['k'], array[1, 2], 60", // one limit per key
      "array['k', 'k'], array[1, 1], 60", // distinct keys
      "array[]::text[], array[]::integer[], 60",
      "array['k', null], array[1, 1], 60",
      "array['k'], array[-1], 60",
    ]) {
      expect(pg.sqlError(`select * from public.rate_limit_hit(${bad})`), bad).toMatch(/invalid rate limit/)
    }
  })

  it('counts weighted hits all or nothing', () => {
    const hit = (cost: number) =>
      pg.sql(`set role service_role; select allowed, hit_counts[1] from public.rate_limit_hit(array['tags:o:x'], array[10], 600, ${cost});`)
    expect(hit(6)).toBe('t|6')
    expect(hit(5)).toBe('f|6') // would go over: nothing taken
    expect(hit(4)).toBe('t|10')
    expect(hit(1)).toBe('f|10')
    expect(pg.sql(`set role service_role; select allowed, hit_counts[1] from public.rate_limit_hit(array['tags:o:y'], array[10], 600, 11);`)).toBe('f|0')
  })

  it('counts the owner and the IP together: both or neither', () => {
    // keys deliberately out of order: hit_counts follows p_keys, not the lock order
    const hit = (owner: string, ownerLimit = 2) =>
      pg.sql(`set role service_role; select allowed, array_to_string(hit_counts, ',')
                from public.rate_limit_hit(array['lib:o:${owner}', 'lib:ip:shared'], array[${ownerLimit}, 5], 600);`)
    expect(hit('alice')).toBe('t|1,1')
    expect(hit('alice')).toBe('t|2,2')
    expect(hit('alice')).toBe('f|2,2') // alice is at her limit: the IP is not counted either
    expect(hit('alice')).toBe('f|2,2')
    expect(hit('bob')).toBe('t|1,3')
    expect(hit('carol', 10)).toBe('t|1,4')
    expect(hit('carol', 10)).toBe('t|2,5')
    expect(hit('carol', 10)).toBe('f|2,5') // now the IP refuses, and carol is not counted
    expect(pg.sql(`select key || '=' || hits from public.rate_limits where key like 'lib:%' order by key`)).toBe(
      'lib:ip:shared=5\nlib:o:alice=2\nlib:o:bob=1\nlib:o:carol=2',
    )
  })

  it('never goes over a rate limit, nor deadlocks, however many requests arrive at once', async () => {
    // 30 connections × 10 requests: 3 owners (limit 10 each) behind one IP
    // (limit 1000, or 24), some passing the keys IP-first, others owner-first
    const storm = async (ipLimit: number) => {
      pg.sql("delete from public.rate_limits where key like 'storm:%'")
      const call = (i: number) => {
        const owner = `'storm:o:${i % 3}', 10`
        const ip = `'storm:ip', ${ipLimit}`
        const [k1, k2] = i % 2 ? [owner, ip] : [ip, owner]
        const [key1, limit1] = k1.split(', ')
        const [key2, limit2] = k2.split(', ')
        return `select allowed from public.rate_limit_hit(array[${key1}, ${key2}], array[${limit1}, ${limit2}], 600);`
      }
      const sessions = Array.from({ length: 30 }, (_, i) => pg.sqlAsync(`set role service_role;\n${call(i).repeat(10)}`))
      const granted = (await Promise.all(sessions)).map(out => out.split('\n').filter(line => line === 't').length)
      const byOwner = [0, 1, 2].map(o => granted.filter((_, i) => i % 3 === o).reduce((a, b) => a + b, 0))
      const counts = Object.fromEntries(
        pg.sql(`select key || '=' || hits from public.rate_limits where key like 'storm:%'`).split('\n').map(l => l.split('=')),
      )
      return { byOwner, total: granted.reduce((a, b) => a + b, 0), counts }
    }

    // Only the owner limits bind: each owner gets exactly 10, and the IP
    // counts only what was granted (30), not the 300 requests
    const owners = await storm(1000)
    expect(owners.byOwner).toEqual([10, 10, 10])
    expect(owners.counts).toEqual({ 'storm:ip': '30', 'storm:o:0': '10', 'storm:o:1': '10', 'storm:o:2': '10' })

    // The IP binds too: exactly 24 granted in all, and every counter matches
    const shared = await storm(24)
    expect(shared.total).toBe(24)
    expect(shared.counts['storm:ip']).toBe('24')
    shared.byOwner.forEach((n, o) => {
      expect(n).toBeLessThanOrEqual(10)
      expect(Number(shared.counts[`storm:o:${o}`])).toBe(n)
    })
  }, 60_000)

  it('takes LLM calls from a daily budget, all or nothing', () => {
    const take = (n: number, cap: number) => pg.sql(`set role service_role; select allowed, used_calls from public.llm_consume(${n}, ${cap});`)
    expect(take(3, 5)).toBe('t|3')
    expect(take(2, 5)).toBe('t|5')
    expect(take(1, 5)).toBe('f|5')
    expect(take(9, 5)).toBe('f|5')
    expect(take(1, 10)).toBe('t|6')
  })

  it('takes LLM calls from an owner’s daily budget too: both caps or nothing', () => {
    pg.sql('truncate public.llm_usage, public.llm_owner_usage')
    const take = (n: number, owner: string | null, ownerCap: number | null, cap = 100) =>
      pg.sql(`set role service_role; select allowed, used_calls, coalesce(owner_calls::text, '-'), coalesce(denied_by, '-')
                from public.llm_consume(${n}, ${cap}, ${owner ? `'${owner}'` : 'null'}, ${ownerCap ?? 'null'});`)
    expect(take(2, 'alice', 3)).toBe('t|2|2|-')
    expect(take(2, 'alice', 3)).toBe('f|2|2|owner') // alice would go over her 3
    expect(take(1, 'alice', 3)).toBe('t|3|3|-')
    expect(take(1, 'bob', 3)).toBe('t|4|1|-') // bob has his own
    expect(take(1, 'bob', 3, 4)).toBe('f|4|1|global') // the global cap, and bob's count is not taken
    expect(take(1, null, null)).toBe('t|5|-|-') // no owner: the global cap only
    expect(pg.sql(`select owner_key || '=' || calls from public.llm_owner_usage order by 1`)).toBe('alice=3\nbob=1')
    expect(pg.sqlError(`select * from public.llm_consume(1, 5, 'x', null)`)).toMatch(/invalid llm_consume/)
  })

  it('never takes more than a cap, however many calls arrive at once', async () => {
    // 30 connections × 5 calls each, all at once, for 3 owners with a
    // daily cap of 10 each (who would want 50 each)
    const storm = async (globalCap: number, owned: (i: number) => boolean) => {
      pg.sql('truncate public.llm_usage, public.llm_owner_usage')
      const call = (i: number) =>
        `select allowed from public.llm_consume(1, ${globalCap}, ${owned(i) ? `'owner-${i % 3}', 10` : 'null, null'});`
      const sessions = Array.from({ length: 30 }, (_, i) => pg.sqlAsync(`set role service_role;\n${call(i).repeat(5)}`))
      const granted = (await Promise.all(sessions)).map(out => out.split('\n').filter(line => line === 't').length)
      const byGroup = [0, 1, 2].map(o => granted.filter((_, i) => i % 3 === o).reduce((a, b) => a + b, 0))
      return { byGroup, total: granted.reduce((a, b) => a + b, 0), used: Number(pg.sql('select calls from public.llm_usage')) }
    }

    // Only the owner caps bind: each owner gets exactly 10
    const owners = await storm(1000, () => true)
    expect(owners.byGroup).toEqual([10, 10, 10])
    expect(owners.used).toBe(30)
    expect(pg.sql(`select owner_key || '=' || calls from public.llm_owner_usage order by 1`)).toBe('owner-0=10\nowner-1=10\nowner-2=10')

    // Both bind (a third of the calls have no owner): never more than the
    // global 60, never more than 10 for an owner, and the counts match what
    // was granted (which owner gets how much depends on arrival order)
    const mixed = await storm(60, i => i % 3 !== 0)
    expect(mixed.total).toBe(mixed.used)
    expect(mixed.used).toBe(60) // demand (50 + 10 + 10) exceeds 60, so the cap fills exactly
    const [, owner1, owner2] = mixed.byGroup
    expect(owner1).toBeLessThanOrEqual(10)
    expect(owner2).toBeLessThanOrEqual(10)
    const counts = Object.fromEntries(
      pg.sql(`select owner_key || '=' || calls from public.llm_owner_usage`).split('\n').filter(Boolean).map(l => l.split('=')),
    )
    expect(Number(counts['owner-1'] ?? 0)).toBe(owner1)
    expect(Number(counts['owner-2'] ?? 0)).toBe(owner2)
  }, 60_000)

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
