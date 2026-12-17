/**
 * A throwaway local Postgres for the migration test: initdb into a temp
 * directory, start it on a Unix socket only, talk to it with psql.
 *
 * Uses the binaries in PG_BIN, or the newest /usr/lib/postgresql/<v>/bin.
 * Postgres refuses to run as root, so under root the server runs as the
 * `postgres` system user. findPostgres() returns null when there is no
 * usable installation (the test is then skipped).
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { chownSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface PgBin {
  dir: string
  uid?: number
  gid?: number
}

export function findPostgres(): PgBin | null {
  const candidates = process.env.PG_BIN
    ? [process.env.PG_BIN]
    : existsSync('/usr/lib/postgresql')
      ? readdirSync('/usr/lib/postgresql')
          .sort((a, b) => Number(b) - Number(a))
          .map(v => `/usr/lib/postgresql/${v}/bin`)
      : []
  const dir = candidates.find(d => ['initdb', 'postgres', 'psql'].every(b => existsSync(join(d, b))))
  if (!dir) return null
  if (process.getuid?.() !== 0) return { dir }
  const id = (flag: string) => spawnSync('id', [flag, 'postgres'], { encoding: 'utf8' })
  const uid = Number(id('-u').stdout.trim())
  const gid = Number(id('-g').stdout.trim())
  return Number.isInteger(uid) && uid > 0 ? { dir, uid, gid } : null
}

export interface PgServer {
  /** Run SQL through psql (ON_ERROR_STOP); returns stdout or throws with stderr. */
  sql(query: string, options?: { tuplesOnly?: boolean }): string
  /** Run SQL and return the error message it fails with (or null if it succeeds). */
  sqlError(query: string): string | null
  /** sql() in its own psql process without blocking: run several at once for concurrency tests. */
  sqlAsync(query: string): Promise<string>
  stop(): Promise<void>
}

export async function startPostgres(bin: PgBin): Promise<PgServer> {
  const base = mkdtempSync(join(tmpdir(), 'aural-pg-'))
  const data = join(base, 'data')
  const owner = bin.uid !== undefined ? { uid: bin.uid, gid: bin.gid } : {}
  if (bin.uid !== undefined) chownSync(base, bin.uid, bin.gid!)

  const init = spawnSync(join(bin.dir, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--no-sync'], {
    encoding: 'utf8',
    ...owner,
  })
  if (init.status !== 0) throw new Error(`initdb failed: ${init.stderr}`)

  const port = String(20000 + Math.floor(Math.random() * 20000))
  const server: ChildProcess = spawn(
    join(bin.dir, 'postgres'),
    ['-D', data, '-k', base, '-p', port, '-c', 'listen_addresses=', '-c', 'fsync=off'],
    { stdio: ['ignore', 'ignore', 'pipe'], ...owner },
  )
  let log = ''
  server.stderr?.on('data', chunk => (log += chunk))

  const psqlArgs = (tuplesOnly: boolean) => [
    '-h', base, '-p', port, '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...(tuplesOnly ? ['-At'] : []),
  ]
  const psql = (input: string, tuplesOnly: boolean) =>
    spawnSync(join(bin.dir, 'psql'), psqlArgs(tuplesOnly), { input, encoding: 'utf8', ...owner })

  for (let i = 0; ; i++) {
    if (psql('select 1', true).status === 0) break
    if (i > 100 || server.exitCode !== null) throw new Error(`postgres did not start: ${log}`)
    await new Promise(r => setTimeout(r, 100))
  }

  return {
    sql(query, { tuplesOnly = true } = {}) {
      const r = psql(query, tuplesOnly)
      if (r.status !== 0) throw new Error(r.stderr || `psql exited with ${r.status}`)
      return r.stdout.trim()
    },
    sqlError(query) {
      const r = psql(query, true)
      return r.status === 0 ? null : r.stderr.trim()
    },
    sqlAsync(query) {
      return new Promise((resolve, reject) => {
        const child = spawn(join(bin.dir, 'psql'), psqlArgs(true), { stdio: ['pipe', 'pipe', 'pipe'], ...owner })
        let out = ''
        let err = ''
        child.stdout.on('data', chunk => (out += chunk))
        child.stderr.on('data', chunk => (err += chunk))
        child.on('error', reject)
        child.on('close', code => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `psql exited with ${code}`))))
        child.stdin.end(query)
      })
    },
    async stop() {
      server.kill('SIGINT')
      await new Promise(r => (server.exitCode !== null ? r(null) : server.once('exit', r)))
      rmSync(base, { recursive: true, force: true })
    },
  }
}
