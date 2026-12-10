import { workerHealth, heartbeatRow, runHeartbeat, STALE_AFTER_MS, HEARTBEAT_INTERVAL_MS } from '@/lib/whatsapp-live/heartbeat.mjs'

const NOW = Date.parse('2026-12-03T12:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()

describe('R2 stale rule (75s, computed at read time)', () => {
  it('constants: beat every 30s, stale after 75s', () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(30_000)
    expect(STALE_AFTER_MS).toBe(75_000)
  })
  it('fresh beat is live', () => {
    expect(workerHealth({ status: 'open', last_heartbeat_at: ago(10_000) }, NOW)).toEqual({ stale: false, ageSeconds: 10, live: true })
  })
  it('exactly 75s is still fresh, 76s is stale', () => {
    expect(workerHealth({ status: 'open', last_heartbeat_at: ago(75_000) }, NOW).stale).toBe(false)
    expect(workerHealth({ status: 'open', last_heartbeat_at: ago(76_000) }, NOW).stale).toBe(true)
  })
  it('a stored "open" status does not make a dead worker live', () => {
    expect(workerHealth({ status: 'open', last_heartbeat_at: ago(10 * 60_000) }, NOW).live).toBe(false)
  })
  it('never beat, null or garbage timestamp is stale', () => {
    for (const row of [null, {}, { status: 'open', last_heartbeat_at: null }, { status: 'open', last_heartbeat_at: 'nope' }])
      expect(workerHealth(row as any, NOW)).toMatchObject({ stale: true, live: false })
  })
  it('fresh beat but not open (e.g. need_manual_relink) is not live', () => {
    expect(workerHealth({ status: 'need_manual_relink', last_heartbeat_at: ago(1000) }, NOW)).toMatchObject({ stale: false, live: false })
  })
  it('clock skew into the future does not go negative', () => {
    expect(workerHealth({ status: 'open', last_heartbeat_at: ago(-5000) }, NOW).ageSeconds).toBe(0)
  })
  it('a beat more than 75s in the FUTURE is stale; small skew is tolerated', () => {
    expect(workerHealth({ status: 'open', last_heartbeat_at: ago(-76_000) }, NOW)).toMatchObject({ stale: true, live: false })
    expect(workerHealth({ status: 'open', last_heartbeat_at: ago(-75_000) }, NOW).stale).toBe(false)
  })
  it('beat row carries project, session and timestamp', () => {
    const r: any = heartbeatRow('p1', { id: 's1', phone: '1', status: 'open' }, [], new Date(NOW))
    expect(r).toMatchObject({ project_id: 'p1', session_id: 's1', last_heartbeat_at: new Date(NOW).toISOString() })
  })
})

describe('R2 endpoint', () => {
  const PA = '7ba94f4c-fb4e-4ee4-bc90-19984c5a8b59'
  function client(rows: any[]) {
    const q: any = { select: () => q, eq: () => q, order: () => q, limit: () => q, then: (f: any) => f({ data: rows, error: null }) }
    return { from: (t: string) => (t === 'whatsapp_sync_state' ? q : { ...q, then: (f: any) => f({ data: [], error: null }) }) }
  }
  async function load(c: any, denied: any = null) {
    jest.resetModules()
    jest.doMock('@/lib/auth', () => ({ getServiceClient: () => c }))
    jest.doMock('@/lib/api-auth', () => ({
      PROJECT_TOKEN_HEADER: 'x-project-token', isAuthBypassed: () => false,
      isValidProjectId: (v: unknown) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v),
      requireProjectAccess: async () => denied,
    }))
    return import('@/app/api/whatsapp-sync/route')
  }
  const req = (h: Record<string, string> = {}) => ({ url: `http://x/api/whatsapp-sync?projectId=${PA}`, headers: new Headers(h) }) as any

  it('rejects callers with no credential (401) and callers denied by project access', async () => {
    const r1 = await (await load(client([]))).GET(req())
    expect(r1.status).toBe(401)
    const denied = { status: 403, json: async () => ({}) }
    const r2 = await (await load(client([]), denied)).GET(req({ 'x-project-token': 't' }))
    expect(r2.status).toBe(403)
  })
  it('reports live=true for a fresh worker and live=false + stale for an old one', async () => {
    const fresh = [{ session_id: 's', status: 'open', last_heartbeat_at: new Date().toISOString() }]
    const old = [{ session_id: 's', status: 'open', last_heartbeat_at: new Date(Date.now() - 300_000).toISOString() }]
    const a = await (await (await load(client(fresh))).GET(req({ 'x-project-token': 't' }))).json()
    expect(a.live).toBe(true); expect(a.workers[0].stale).toBe(false)
    const b = await (await (await load(client(old))).GET(req({ 'x-project-token': 't' }))).json()
    expect(b.live).toBe(false); expect(b.workers[0].stale).toBe(true); expect(b.staleAfterSeconds).toBe(75)
  })
})

describe('R2 worker beat (fakes, no WhatsApp session, no DB)', () => {
  const mk = (err: any = null) => {
    const upserts: any[] = []
    const supabase = { from: (t: string) => ({ upsert: async (row: any, opts: any) => { upserts.push({ t, row, opts }); return { error: err } } }) }
    const manager = { getStatus: () => ({ sessions: [{ id: 'a', phone: '1', status: 'open' }, { id: 'b', phone: '2', status: 'connecting' }] }), getGroups: () => [{ jid: 'g@g.us', name: 'G', memberCount: 3 }] }
    return { upserts, supabase, manager }
  }
  it('upserts one stamped row per session into whatsapp_sync_state for the project', async () => {
    const { upserts, supabase, manager } = mk()
    await runHeartbeat({ supabase, manager, projectId: 'p1', conflict: 'project_id,session_id', now: () => new Date(NOW) })
    expect(upserts.map((u) => u.row.session_id)).toEqual(['a', 'b'])
    for (const u of upserts) {
      expect(u.t).toBe('whatsapp_sync_state')
      expect(u.row).toMatchObject({ project_id: 'p1', last_heartbeat_at: new Date(NOW).toISOString() })
      expect(u.opts).toEqual({ onConflict: 'project_id,session_id' })
    }
  })
  it('a write error or a throw is logged and never escapes (the beat loop survives)', async () => {
    const logs: string[] = []
    const a = mk({ message: 'boom' })
    await runHeartbeat({ ...a, projectId: 'p1', conflict: 'c', logError: (...x: any[]) => logs.push(x.join(' ')) })
    expect(logs.join()).toMatch(/boom/)
    const manager = { getStatus: () => { throw new Error('dead') }, getGroups: () => [] }
    await expect(runHeartbeat({ supabase: a.supabase, manager, projectId: 'p1', conflict: 'c', logError: () => {} })).resolves.toBeUndefined()
  })
})
