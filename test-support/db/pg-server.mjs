// Starts a throwaway local Postgres (embedded-postgres is ESM-only, so it lives
// in its own process; jest talks to it over 127.0.0.1 with `pg`).
// Prints "READY <port>" and runs until stdin closes or it is signalled.
import EmbeddedPostgres from 'embedded-postgres'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const port = Number(process.argv[2])
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wh-pg-'))
const pg = new EmbeddedPostgres({
  databaseDir: dir, user: 'postgres', password: 'pw', port, persistent: false,
  onLog: () => {}, onError: () => {},
})
let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  try { await pg.stop() } catch {}
  fs.rmSync(dir, { recursive: true, force: true })
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
process.stdin.on('end', stop)
process.stdin.resume()
await pg.initialise()
await pg.start()
console.log(`READY ${port}`)
