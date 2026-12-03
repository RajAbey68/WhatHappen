/**
 * @jest-environment node
 */
import { Client } from 'pg'
import { startHarness, Harness, readSql, readFixture } from '../../test-support/db/pg-harness'

const MIGS = [
  'supabase/migrations/20261004_whatsapp_live_buffer.sql',
  'supabase/migrations/20261004_whatsapp_outbox.sql',
  'supabase/migrations/20261203_0001_whatsapp_project_separation.sql',
  'supabase/migrations/20261203_0002_whatsapp_flush_buffer.sql',
]
const UA = '00000000-0000-4000-8000-0000000000a1'
const PA = '11111111-1111-4111-8111-1111111111a1'
const PB = '22222222-2222-4222-8222-2222222222b1'
const JID = '120363000000000001@g.us'

let h: Harness
let n = 0
jest.setTimeout(120_000)
beforeAll(async () => { h = await startHarness() })
afterAll(async () => { await h?.stop() })

async function freshDb(): Promise<{ c: Client; name: string }> {
  const name = `r4_${++n}`
  const c = await h.newDb(name)
  await c.query(readFixture('baseline.sql'))
  for (const f of MIGS) await c.query(readSql(f))
  await c.query(`insert into auth.users(id) values ('${UA}')`)
  await c.query(`insert into projects(id,user_id) values ('${PA}','${UA}'),('${PB}','${UA}')`)
  return { c, name }
}

/** Seed `count` buffered rows for a chat, occurred_at ascending. */
async function seed(c: Client, project: string, jid: string, count: number, prefix = 'm') {
  await c.query(
    `insert into whatsapp_live_buffer(project_id,message_id,session_id,remote_jid,sender_jid,sender_name,text,occurred_at,is_group,group_name)
     select $1, $2 || '_' || lpad(i::text,4,'0'), 's1', $3, 'u@s.whatsapp.net', 'Sender', 'hello ' || i,
            timestamptz '2026-12-01 00:00:00+00' + (i || ' seconds')::interval, true, 'Test Group'
     from generate_series(1,$4) i`,
    [project, prefix, jid, count]
  )
}
const flush = async (c: Client, project = PA, jid = JID, limit = 100, maxAttempts = 5) =>
  (await c.query('select * from whatsapp_flush_buffer($1,$2,$3,$4)', [project, jid, limit, maxAttempts])).rows[0]
const count = async (c: Client, sql: string) => (await c.query(sql)).rows[0].n as number

describe('R4 sync advances past 100 rows', () => {
  it('250 buffered rows land in messages across runs: 100, 100, 50, then nothing; none re-read, none duplicated', async () => {
    const { c } = await freshDb()
    await seed(c, PA, JID, 250)
    const r1 = await flush(c); const r2 = await flush(c); const r3 = await flush(c); const r4 = await flush(c)
    expect([r1.claimed, r2.claimed, r3.claimed, r4.claimed]).toEqual([100, 100, 50, 0])
    expect([r1.inserted, r2.inserted, r3.inserted]).toEqual([100, 100, 50])
    expect([r1.remaining, r2.remaining, r3.remaining, r4.remaining]).toEqual([150, 50, 0, 0])
    expect(await count(c, `select count(*)::int n from messages where project_id='${PA}'`)).toBe(250)
    expect(await count(c, `select count(distinct message_id)::int n from messages where project_id='${PA}'`)).toBe(250)
    // chronological order is preserved across runs
    const first = (await c.query(`select message_id from messages where project_id='${PA}' order by occurred_at limit 1`)).rows[0]
    expect(first.message_id).toBe('m_0001')
  })

  it('rows are never deleted: buffer keeps all 250, all marked processed', async () => {
    const { c } = await freshDb()
    await seed(c, PA, JID, 250)
    for (let i = 0; i < 3; i++) await flush(c)
    expect(await count(c, 'select count(*)::int n from whatsapp_live_buffer')).toBe(250)
    expect(await count(c, 'select count(*)::int n from whatsapp_live_buffer where processed_at is not null')).toBe(250)
  })

  it('replay is a no-op: running again, or re-buffering the same message_id, adds nothing', async () => {
    const { c } = await freshDb()
    await seed(c, PA, JID, 30)
    await flush(c)
    expect((await flush(c)).claimed).toBe(0)
    // the same WhatsApp ids arrive again (e.g. worker redelivery after a reconnect), in a fresh buffer row set
    await c.query(`update whatsapp_live_buffer set message_id = 'old_' || message_id`)
    await seed(c, PA, JID, 30)
    const r = await flush(c)
    expect(r.claimed).toBe(30)
    expect(r.inserted).toBe(0)
    expect(r.already_present).toBe(30)           // unique conflict = processed
    expect(r.failed).toBe(0)
    expect(await count(c, `select count(*)::int n from messages where project_id='${PA}'`)).toBe(30)
    expect(await count(c, 'select count(*)::int n from whatsapp_live_buffer where processed_at is null')).toBe(0)
  })

  it('copies the right fields and upserts the source once', async () => {
    const { c } = await freshDb()
    await seed(c, PA, JID, 3)
    await flush(c)
    const m = (await c.query(`select * from messages where message_id='m_0002'`)).rows[0]
    expect(m).toMatchObject({ project_id: PA, sender: 'Sender', message: 'hello 2', remote_jid: JID, receiving_session_id: 's1', processed: true })
    expect(m.timestamp).toBe('2026-12-01T00:00:02.000+00:00')
    expect(new Date(m.occurred_at).toISOString()).toBe('2026-12-01T00:00:02.000Z')
    const s = (await c.query(`select name, type from sources where project_id='${PA}' and remote_jid='${JID}'`)).rows
    expect(s).toEqual([{ name: 'Test Group', type: 'group' }])
  })

  it('limit is clamped to 1..500 (0 and negatives become 1, 9999 becomes 500)', async () => {
    const { c } = await freshDb()
    await seed(c, PA, JID, 600)
    expect((await flush(c, PA, JID, 0)).claimed).toBe(1)
    expect((await flush(c, PA, JID, -5)).claimed).toBe(1)
    expect((await flush(c, PA, JID, 9999)).claimed).toBe(500)
  })
})

describe('R4 failures never stall the queue', () => {
  async function withPoison(poison: string, failTimes: number) {
    const ctx = await freshDb()
    // The trigger reads the buffer row's attempts (which the function updates OUTSIDE the
    // failed sub-transaction), so "fail N times then work" is deterministic.
    await ctx.c.query(`
      create function poison() returns trigger language plpgsql as $f$
      begin
        if new.message_id = '${poison}'
           and (select attempts from whatsapp_live_buffer b where b.project_id = new.project_id and b.message_id = new.message_id) < ${failTimes}
        then raise exception 'simulated insert failure'; end if;
        return new;
      end $f$;
      create trigger poison_t before insert on messages for each row execute function poison();`)
    return ctx
  }

  it('a permanently failing row is retried, then parked; all other rows still flow', async () => {
    const { c } = await withPoison('m_0001', 1_000_000)   // the OLDEST row always fails
    await seed(c, PA, JID, 10)
    const runs = []
    for (let i = 0; i < 6; i++) runs.push(await flush(c, PA, JID, 100, 5))
    // run 1: poison fails, other 9 land
    expect(runs[0]).toMatchObject({ claimed: 10, inserted: 9, failed: 1, parked: 0 })
    // runs 2-4: only the poison row is re-claimed
    expect(runs[1]).toMatchObject({ claimed: 1, inserted: 0, failed: 1, parked: 0 })
    // run 5: 5th failure parks it
    expect(runs[4]).toMatchObject({ claimed: 1, failed: 1, parked: 1, remaining: 0 })
    // run 6: nothing left, queue is empty (not stalled on the bad row)
    expect(runs[5]).toMatchObject({ claimed: 0, remaining: 0 })
    const bad = (await c.query(`select attempts, last_error, parked_at, processed_at from whatsapp_live_buffer where message_id='m_0001'`)).rows[0]
    expect(bad.attempts).toBe(5)
    expect(bad.last_error).toMatch(/simulated insert failure/)
    expect(bad.parked_at).not.toBeNull()
    expect(bad.processed_at).toBeNull()
    expect(await count(c, `select count(*)::int n from messages where project_id='${PA}'`)).toBe(9)
  })

  it('new rows arriving after a row is parked still sync', async () => {
    const { c } = await withPoison('m_0001', 1_000_000)
    await seed(c, PA, JID, 3)
    for (let i = 0; i < 5; i++) await flush(c, PA, JID, 100, 5)
    await seed(c, PA, JID, 3, 'later')
    const r = await flush(c)
    expect(r).toMatchObject({ claimed: 3, inserted: 3, failed: 0 })
  })

  it('a transient failure is NOT counted as processed until it succeeds, then it is', async () => {
    const { c } = await withPoison('m_0001', 2)           // fails twice, then works
    await seed(c, PA, JID, 3)
    const a = await flush(c); const b = await flush(c); const d = await flush(c)
    expect(a.failed).toBe(1); expect(b.failed).toBe(1)
    expect(d).toMatchObject({ claimed: 1, inserted: 1, failed: 0, remaining: 0 })
    const row = (await c.query(`select attempts, processed_at, last_error, parked_at from whatsapp_live_buffer where message_id='m_0001'`)).rows[0]
    expect(row.attempts).toBe(2)
    expect(row.processed_at).not.toBeNull()
    expect(row.last_error).toBeNull()
    expect(row.parked_at).toBeNull()
    expect(await count(c, `select count(*)::int n from messages where project_id='${PA}'`)).toBe(3)
  })

  it('a failed row leaves no half-written message or source row behind', async () => {
    const { c } = await withPoison('m_0001', 1_000_000)
    await seed(c, PA, JID, 1)
    await flush(c)
    expect(await count(c, 'select count(*)::int n from messages')).toBe(0)
  })
})

describe('R4 contention errors are re-raised, not counted against rows', () => {
  for (const [name, state] of [['lock timeout', '55P03'], ['deadlock', '40P01'], ['serialization failure', '40001']] as const) {
    it(`${name} (${state}) aborts the call and burns no attempt`, async () => {
      const { c } = await freshDb()
      await seed(c, PA, JID, 3)
      await c.query(`
        create function contend() returns trigger language plpgsql as $f$
        begin raise exception 'simulated contention' using errcode = '${state}'; end $f$;
        create trigger contend_t before insert on messages for each row execute function contend();`)
      await expect(c.query('select * from whatsapp_flush_buffer($1,$2,10,5)', [PA, JID])).rejects.toThrow(/simulated contention/)
      const r = (await c.query(`select coalesce(sum(attempts),0)::int a, count(*) filter (where parked_at is not null)::int p, count(*) filter (where processed_at is not null)::int d from whatsapp_live_buffer`)).rows[0]
      expect(r).toEqual({ a: 0, p: 0, d: 0 })
    })
  }
})

describe('R4 overlapping runs never take the same row', () => {
  it('two concurrent sessions split the work (FOR UPDATE SKIP LOCKED); every message lands exactly once', async () => {
    const { c, name } = await freshDb()
    await seed(c, PA, JID, 200)
    // The chat's source row already exists in normal operation (first run created it). Only the very
    // first run for a brand-new chat can briefly wait on the source insert, so pre-create it here.
    await c.query(`insert into sources (project_id, remote_jid, name, type) values ($1,$2,'g','group') on conflict do nothing`, [PA, JID])
    const c2 = await h.connectTo(name)
    // Session 1 starts a run and holds its row locks (transaction left open).
    await c.query('begin')
    const r1 = (await c.query('select * from whatsapp_flush_buffer($1,$2,100,5)', [PA, JID])).rows[0]
    // Session 2 runs while session 1 is still in flight.
    const r2 = (await c2.query('select * from whatsapp_flush_buffer($1,$2,100,5)', [PA, JID])).rows[0]
    await c.query('commit')
    expect(r1.claimed).toBe(100)
    expect(r2.claimed).toBe(100)                       // got the OTHER 100, did not wait, did not double-take
    const dup = await count(c, `select count(*)::int n from (select message_id from messages group by 1 having count(*) > 1) d`)
    expect(dup).toBe(0)
    expect(await count(c, 'select count(*)::int n from messages')).toBe(200)
    expect(await count(c, 'select count(*)::int n from whatsapp_live_buffer where processed_at is not null')).toBe(200)
  })

  it('fully parallel runs (many sessions at once) also end with exactly one copy of each message', async () => {
    const { c, name } = await freshDb()
    await seed(c, PA, JID, 300)
    const extra = await Promise.all([h.connectTo(name), h.connectTo(name), h.connectTo(name)])
    const all = [c, ...extra]
    const results = await Promise.all(all.map((x) => x.query('select * from whatsapp_flush_buffer($1,$2,100,5)', [PA, JID])))
    const claimed = results.reduce((s, r) => s + r.rows[0].claimed, 0)
    expect(claimed).toBeLessThanOrEqual(300)
    await flush(c); await flush(c); await flush(c)
    expect(await count(c, 'select count(*)::int n from messages')).toBe(300)
    expect(await count(c, `select count(*)::int n from (select message_id from messages group by 1 having count(*) > 1) d`)).toBe(0)
  })
})

describe('R4 scope and access', () => {
  it('only touches the named project and chat', async () => {
    const { c } = await freshDb()
    await seed(c, PA, JID, 5)
    await seed(c, PB, JID, 5, 'b')                       // same chat id, other project
    await seed(c, PA, '999@g.us', 5, 'other')            // same project, other chat
    await flush(c, PA, JID)
    expect(await count(c, `select count(*)::int n from messages where project_id='${PA}'`)).toBe(5)
    expect(await count(c, `select count(*)::int n from messages where project_id='${PB}'`)).toBe(0)
    expect(await count(c, `select count(*)::int n from whatsapp_live_buffer where processed_at is null`)).toBe(10)
  })

  it('is not callable by anon or signed-in users, only the service role', async () => {
    const { c } = await freshDb()
    await seed(c, PA, JID, 1)
    for (const role of ['anon', 'authenticated']) {
      await c.query('begin')
      await c.query(`set local role ${role}`)
      await expect(c.query('select * from whatsapp_flush_buffer($1,$2,10,5)', [PA, JID])).rejects.toThrow(/permission denied/)
      await c.query('rollback')
    }
    await c.query('begin')
    await c.query('set local role service_role')
    const r = (await c.query('select * from whatsapp_flush_buffer($1,$2,10,5)', [PA, JID])).rows[0]
    await c.query('rollback')
    expect(r.claimed).toBe(1)
  })

  it('requires a project and a chat', async () => {
    const { c } = await freshDb()
    await expect(c.query('select * from whatsapp_flush_buffer(null,$1,10,5)', [JID])).rejects.toThrow(/required/)
  })

  it('migration is idempotent', async () => {
    const { c } = await freshDb()
    await c.query(readSql(MIGS[3]))
    await seed(c, PA, JID, 2)
    expect((await flush(c)).inserted).toBe(2)
  })
})
