/**
 * Local throwaway Postgres for DB tests (real Postgres via embedded-postgres).
 *
 * SAFETY (never touch production):
 *  - Only ever connects to 127.0.0.1 on a random high port it started itself.
 *  - assertLocalOnly() aborts if a URL/host is not local or mentions the
 *    production project ref. Called on every connection.
 *  - Does NOT read .env files or any SUPABASE_* / DATABASE_URL variable.
 *  - Never starts a WhatsApp session and never reads an auth-state folder.
 */
import { spawn } from 'child_process'
import { Client } from 'pg'
import fs from 'fs'
import path from 'path'

export const PROD_REF = 'pomgvxdokjmxyfbgazls'

export function assertLocalOnly(hostOrUrl: string) {
  const s = String(hostOrUrl)
  if (s.includes(PROD_REF) || /supabase\.(co|com)/i.test(s)) {
    throw new Error(`REFUSING: target mentions production/Supabase cloud: ${PROD_REF}`)
  }
  const host = s.includes('://') ? new URL(s).hostname : s
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error(`REFUSING: not a local host: ${host}`)
  }
}

export type Harness = {
  port: number
  admin: Client
  /** Fresh empty database; returns a connected superuser client. */
  newDb(name: string): Promise<Client>
  /** Extra connection to an existing database (for overlapping-session tests). */
  connectTo(name: string): Promise<Client>
  stop(): Promise<void>
}

export async function startHarness(): Promise<Harness> {
  const port = 55000 + Math.floor(Math.random() * 9000)
  const child = spawn(process.execPath, [path.join(__dirname, 'pg-server.mjs'), String(port)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: path.resolve(__dirname, '../..'),
  })
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('local postgres did not start in 60s')), 60_000)
    let out = ''
    child.stdout!.on('data', (d) => { out += d; if (out.includes('READY')) { clearTimeout(t); resolve() } })
    child.stderr!.on('data', (d) => { out += d })
    child.on('exit', (code) => { clearTimeout(t); reject(new Error(`pg-server exited ${code}: ${out.slice(-500)}`)) })
  })
  const connect = async (database: string) => {
    assertLocalOnly('127.0.0.1')
    const c = new Client({ host: '127.0.0.1', port, user: 'postgres', password: 'pw', database })
    await c.connect()
    return c
  }
  const admin = await connect('postgres')
  const clients: Client[] = []
  return {
    port, admin,
    async newDb(name: string) {
      await admin.query(`create database ${name}`)
      const c = await connect(name)
      clients.push(c)
      return c
    },
    async connectTo(name: string) {
      const c = await connect(name)
      clients.push(c)
      return c
    },
    async stop() {
      for (const c of clients) await c.end().catch(() => {})
      await admin.end().catch(() => {})
      child.removeAllListeners('exit')
      child.stdin!.end()
      await new Promise((r) => { child.on('exit', r); setTimeout(r, 15000) })
    },
  }
}

const ROOT = path.resolve(__dirname, '../..')
export const readSql = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
export const readFixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8')
