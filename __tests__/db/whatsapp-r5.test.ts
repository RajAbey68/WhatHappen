/**
 * @jest-environment node
 */
import { Client } from 'pg'
import { startHarness, Harness, readSql, readFixture, assertLocalOnly, PROD_REF } from '../../test-support/db/pg-harness'

const LIVE = [
  'supabase/migrations/20261004_whatsapp_live_buffer.sql',
  'supabase/migrations/20261004_whatsapp_outbox.sql',
]
const R5 = 'supabase/migrations/20261203_0001_whatsapp_project_separation.sql'

const UA = '00000000-0000-4000-8000-0000000000a1'
const UB = '00000000-0000-4000-8000-0000000000b1'
const PA = '11111111-1111-4111-8111-1111111111a1'
const PB = '22222222-2222-4222-8222-2222222222b1'

let h: Harness
let n = 0
jest.setTimeout(120_000)
beforeAll(async () => { h = await startHarness() })
afterAll(async () => { await h?.stop() })

/** Fresh DB with the baseline + the existing live-sync migrations (pre-R5 state). */
async function preR5Db(): Promise<Client> {
  const c = await h.newDb(`t${++n}`)
  await c.query(readFixture('baseline.sql'))
  for (const f of LIVE) await c.query(readSql(f))
  await c.query(`insert into auth.users(id) values ('${UA}'),('${UB}')`)
  await c.query(`insert into projects(id,user_id,name) values ('${PA}','${UA}','A'),('${PB}','${UB}','B')`)
  return c
}

async function asRole<T>(c: Client, role: string, sub: string | null, fn: () => Promise<T>): Promise<T> {
  await c.query('begin')
  try {
    await c.query(`set local role ${role}`)
    if (sub) await c.query(`select set_config('request.jwt.claim.sub', '${sub}', true)`)
    return await fn()
  } finally {
    await c.query('rollback')
  }
}

const bufRow = (project: string | null, id: string, jid = '1@s.whatsapp.net') =>
  project
    ? `insert into whatsapp_live_buffer(project_id,message_id,session_id,remote_jid,sender_jid,sender_name,text,occurred_at) values ('${project}','${id}','s1','${jid}','x','x','hi',now())`
    : `insert into whatsapp_live_buffer(message_id,session_id,remote_jid,sender_jid,sender_name,text,occurred_at) values ('${id}','s1','${jid}','x','x','hi',now())`

describe('test harness safety', () => {
  it('refuses production and non-local targets', () => {
    expect(() => assertLocalOnly(`db.${PROD_REF}.supabase.co`)).toThrow(/REFUSING/)
    expect(() => assertLocalOnly('postgresql://u:p@db.example.com:5432/x')).toThrow(/REFUSING/)
    expect(() => assertLocalOnly('10.0.0.5')).toThrow(/REFUSING/)
    expect(() => assertLocalOnly('127.0.0.1')).not.toThrow()
    expect(() => assertLocalOnly('postgresql://u:p@localhost:5432/x')).not.toThrow()
  })
})

describe('R5 migration', () => {
  it('applies cleanly on an empty pre-R5 database and sets NOT NULL + keys', async () => {
    const c = await preR5Db()
    await c.query(readSql(R5))
    const cols = await c.query(`select table_name, is_nullable from information_schema.columns where column_name='project_id' and table_name in ('whatsapp_live_buffer','whatsapp_sync_state','whatsapp_outbox') order by 1`)
    expect(cols.rows).toEqual([
      { table_name: 'whatsapp_live_buffer', is_nullable: 'NO' },
      { table_name: 'whatsapp_outbox', is_nullable: 'NO' },
      { table_name: 'whatsapp_sync_state', is_nullable: 'NO' },
    ])
    await expect(c.query(bufRow(null, 'wa_nop'))).rejects.toThrow(/null value|not-null/i)
  })

  it('is idempotent (second run is a no-op)', async () => {
    const c = await preR5Db()
    await c.query(readSql(R5))
    await c.query(bufRow(PA, 'wa_1'))
    await c.query(readSql(R5))
    expect((await c.query('select count(*)::int n from whatsapp_live_buffer')).rows[0].n).toBe(1)
  })

  it('FAILS CLOSED when rows exist and no backfill project is named', async () => {
    const c = await preR5Db()
    await c.query(bufRow(null, 'wa_orphan'))
    await expect(c.query(readSql(R5))).rejects.toThrow(/Refusing to guess/)
    // nothing was changed
    const col = await c.query(`select 1 from information_schema.columns where table_name='whatsapp_live_buffer' and column_name='project_id'`)
    expect(col.rowCount).toBe(0)
  })

  it('also fails closed for orphan sync_state rows', async () => {
    const c = await preR5Db()
    await c.query(`insert into whatsapp_sync_state(session_id) values ('s1')`)
    await expect(c.query(readSql(R5))).rejects.toThrow(/Refusing to guess/)
  })

  it('backfills to the named project when the operator sets it', async () => {
    const c = await preR5Db()
    await c.query(bufRow(null, 'wa_orphan'))
    await c.query(`insert into whatsapp_sync_state(session_id) values ('s1')`)
    await c.query(`select set_config('whathappen.backfill_project_id', '${PA}', false)`)
    await c.query(readSql(R5))
    expect((await c.query('select project_id from whatsapp_live_buffer')).rows[0].project_id).toBe(PA)
    expect((await c.query('select project_id from whatsapp_sync_state')).rows[0].project_id).toBe(PA)
  })

  it('rejects a backfill project that does not exist, or is not a uuid', async () => {
    const c = await preR5Db()
    await c.query(bufRow(null, 'wa_orphan'))
    await c.query(`select set_config('whathappen.backfill_project_id', '33333333-3333-4333-8333-333333333333', false)`)
    await expect(c.query(readSql(R5))).rejects.toThrow(/not an existing project/)
    await c.query(`select set_config('whathappen.backfill_project_id', 'not-a-uuid', false)`)
    await expect(c.query(readSql(R5))).rejects.toThrow(/not a uuid/)
  })

  it('message_id is unique per project, not globally; state key is per project', async () => {
    const c = await preR5Db()
    await c.query(readSql(R5))
    await c.query(bufRow(PA, 'wa_same'))
    await c.query(bufRow(PB, 'wa_same'))
    await expect(c.query(bufRow(PA, 'wa_same'))).rejects.toThrow(/duplicate key/)
    await c.query(`insert into whatsapp_sync_state(project_id,session_id) values ('${PA}','s1'),('${PB}','s1')`)
    await expect(c.query(`insert into whatsapp_sync_state(project_id,session_id) values ('${PA}','s1')`)).rejects.toThrow(/duplicate key/)
  })
})

describe('R5 RLS through the real user path (authenticated / anon roles, not the service key)', () => {
  async function seeded() {
    const c = await preR5Db()
    await c.query(readSql(R5))
    await c.query(bufRow(PA, 'wa_a1', 'aaa@g.us'))
    await c.query(bufRow(PA, 'wa_a2', 'aaa@g.us'))
    await c.query(bufRow(PB, 'wa_b1', 'bbb@g.us'))
    await c.query(`insert into whatsapp_sync_state(project_id,session_id,phone) values ('${PA}','sa','111'),('${PB}','sb','222')`)
    await c.query(`insert into whatsapp_outbox(project_id,to_jid,text) values ('${PA}','1@s.whatsapp.net','a'),('${PB}','2@s.whatsapp.net','b')`)
    return c
  }
  const tables = ['whatsapp_live_buffer', 'whatsapp_sync_state', 'whatsapp_outbox']

  it('user A sees only project A rows in all three tables', async () => {
    const c = await seeded()
    await asRole(c, 'authenticated', UA, async () => {
      for (const t of tables) {
        const r = await c.query(`select distinct project_id from ${t}`)
        expect(r.rows.map((x) => x.project_id)).toEqual([PA])
      }
      expect((await c.query('select count(*)::int n from whatsapp_live_buffer')).rows[0].n).toBe(2)
    })
  })

  it('user B cannot read A: filtering explicitly by A returns nothing', async () => {
    const c = await seeded()
    await asRole(c, 'authenticated', UB, async () => {
      for (const t of tables) {
        const r = await c.query(`select count(*)::int n from ${t} where project_id = '${PA}'`)
        expect(r.rows[0].n).toBe(0)
      }
    })
  })

  it('a signed-in user cannot write or import another project\'s rows (insert/update/delete denied)', async () => {
    const c = await seeded()
    await asRole(c, 'authenticated', UB, async () => {
      await expect(c.query(bufRow(PA, 'wa_evil'))).rejects.toThrow(/row-level security/)
    })
    // even their own project: writes are service-role only
    await asRole(c, 'authenticated', UB, async () => {
      await expect(c.query(bufRow(PB, 'wa_own'))).rejects.toThrow(/row-level security/)
    })
    await asRole(c, 'authenticated', UB, async () => {
      const u = await c.query(`update whatsapp_live_buffer set text='x' where project_id='${PA}'`)
      expect(u.rowCount).toBe(0)
      const d = await c.query(`delete from whatsapp_outbox where project_id='${PA}'`)
      expect(d.rowCount).toBe(0)
    })
    expect((await c.query(`select count(*)::int n from whatsapp_live_buffer where project_id='${PA}'`)).rows[0].n).toBe(2)
  })

  it('anon sees nothing', async () => {
    const c = await seeded()
    await asRole(c, 'anon', null, async () => {
      for (const t of tables) {
        expect((await c.query(`select count(*)::int n from ${t}`)).rows[0].n).toBe(0)
      }
    })
  })

  it('authenticated with no sub claim sees nothing', async () => {
    const c = await seeded()
    await asRole(c, 'authenticated', null, async () => {
      for (const t of tables) {
        expect((await c.query(`select count(*)::int n from ${t}`)).rows[0].n).toBe(0)
      }
    })
  })

  it('control: the same rows ARE visible to the service role (so the denials above are RLS, not empty tables)', async () => {
    const c = await seeded()
    await asRole(c, 'service_role', null, async () => {
      expect((await c.query('select count(*)::int n from whatsapp_live_buffer')).rows[0].n).toBe(3)
    })
  })
})
