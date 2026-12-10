/**
 * @jest-environment node
 */
import { requireProjectId, bufferRow } from '@/lib/whatsapp-live/worker-config.mjs'
import { drainOutbox } from '@/lib/whatsapp-live/outbox-drain.mjs'

const PA = '11111111-1111-4111-8111-1111111111a1'
const PB = '22222222-2222-4222-8222-2222222222b1'

describe('R5 worker project id is required', () => {
  it.each([undefined, '', 'abc', 'not-a-uuid', '11111111-1111-1111-1111', ' ' + PA])('rejects %p', (v) => {
    expect(() => requireProjectId({ WHATHAPPEN_PROJECT_ID: v })).toThrow(/WHATHAPPEN_PROJECT_ID is required/)
  })
  it('accepts a uuid', () => {
    expect(requireProjectId({ WHATHAPPEN_PROJECT_ID: PA })).toBe(PA)
  })
  it('every buffer row carries the worker project id', () => {
    const row: any = bufferRow(PA, {
      messageId: 'X1', sessionId: 's', remoteJid: 'j@g.us', senderJid: 'u', senderName: 'n', text: 't',
      timestampIso: '2026-12-03T00:00:00Z', isGroup: true, groupName: 'g',
    })
    expect(row.project_id).toBe(PA)
    expect(row.message_id).toBe('wa_X1')
  })
})

/** Records every .eq() so tests can assert the project filter is applied. */
function recordingClient(data: any[] = []) {
  const calls: { table: string; eq: Record<string, unknown>; op: string }[] = []
  const from = (table: string) => {
    const rec = { table, eq: {} as Record<string, unknown>, op: 'select' }
    calls.push(rec)
    const chain: any = {
      select: () => chain, update: () => { rec.op = 'update'; return chain },
      eq: (k: string, v: unknown) => { rec.eq[k] = v; return chain },
      lte: () => chain, order: () => chain, limit: () => Promise.resolve({ data, error: null }),
      then: (res: any) => res({ data, error: null }),
    }
    return chain
  }
  return { client: { from }, calls }
}

describe('R5 outbox drain only touches its own project', () => {
  const env = { WHATHAPPEN_SEND_ENABLED: 'true' }
  it('refuses to run without a projectId', async () => {
    const { client } = recordingClient()
    await expect(
      drainOutbox({ supabase: client, manager: { getStatus: () => ({ status: 'open' }), sendText: jest.fn() } } as any, env)
    ).rejects.toThrow(/projectId/)
  })
  it('filters the due-rows read and the claim by project_id', async () => {
    const row = { id: 'r1', to_jid: '1@s.whatsapp.net', text: 'hi', attempts: 0, max_attempts: 3 }
    const { client, calls } = recordingClient([row])
    const manager = { getStatus: () => ({ status: 'open' }), sendText: jest.fn().mockResolvedValue(undefined) }
    await drainOutbox({ supabase: client, manager, projectId: PA, log: () => {}, logError: () => {} } as any, env)
    const outbox = calls.filter((c) => c.table === 'whatsapp_outbox')
    expect(outbox.length).toBeGreaterThan(0)
    const read = outbox.find((c) => c.op === 'select')!
    expect(read.eq.project_id).toBe(PA)
    const claim = outbox.find((c) => c.op === 'update')!
    expect(claim.eq.project_id).toBe(PA)
    expect(Object.values(read.eq)).not.toContain(PB)
  })
})

describe('R5 whatsapp-sync route scopes every query to the caller project', () => {
  async function loadRoute(client: any) {
    jest.resetModules()
    jest.doMock('@/lib/auth', () => ({ getServiceClient: () => client }))
    jest.doMock('@/lib/api-auth', () => ({
      PROJECT_TOKEN_HEADER: 'x-project-token',
      isAuthBypassed: () => true,
      isValidProjectId: (v: unknown) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v),
      requireProjectAccess: async () => null,
    }))
    return import('@/app/api/whatsapp-sync/route')
  }
  it('GET: workers and buffered chats are filtered by project_id', async () => {
    const { client, calls } = recordingClient([])
    const route = await loadRoute(client)
    const res = await route.GET({ url: `http://x/api/whatsapp-sync?projectId=${PA}`, headers: new Headers() } as any)
    expect(res.status).toBe(200)
    const tables = calls.filter((c) => c.table === 'whatsapp_sync_state' || c.table === 'whatsapp_live_buffer')
    expect(tables.map((c) => c.table).sort()).toEqual(['whatsapp_live_buffer', 'whatsapp_sync_state'])
    for (const c of tables) expect(c.eq.project_id).toBe(PA)
  })
  it('POST: the flush rpc is called with the caller project and chat', async () => {
    const { client } = recordingClient([])
    const rpc = jest.fn().mockResolvedValue({ data: [{ claimed: 0, inserted: 0, already_present: 0, failed: 0, remaining: 0 }], error: null })
    ;(client as any).rpc = rpc
    const route = await loadRoute(client)
    const res = await route.POST({ headers: new Headers(), json: async () => ({ projectId: PA, remoteJid: 'j@g.us' }) } as any)
    expect(res.status).toBe(200)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc.mock.calls[0][0]).toBe('whatsapp_flush_buffer')
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_project_id: PA, p_remote_jid: 'j@g.us' })
  })
  describe('POST auth (flush path)', () => {
    async function loadAuth(denied: any, bypass = false) {
      jest.resetModules()
      const { client } = recordingClient([])
      const rpc = jest.fn().mockResolvedValue({ data: [{}], error: null })
      ;(client as any).rpc = rpc
      jest.doMock('@/lib/auth', () => ({ getServiceClient: () => client }))
      jest.doMock('@/lib/api-auth', () => ({
        PROJECT_TOKEN_HEADER: 'x-project-token', isAuthBypassed: () => bypass,
        isValidProjectId: (v: unknown) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v),
        requireProjectAccess: async () => denied,
      }))
      return { route: await import('@/app/api/whatsapp-sync/route'), rpc }
    }
    const body = { projectId: PA, remoteJid: 'j@g.us' }
    it('401 with no credential, and the flush never runs', async () => {
      const { route, rpc } = await loadAuth(null)
      const res = await route.POST({ headers: new Headers(), json: async () => body } as any)
      expect(res.status).toBe(401)
      expect(rpc).not.toHaveBeenCalled()
    })
    it('403 when project access is denied, and the flush never runs', async () => {
      const { route, rpc } = await loadAuth({ status: 403, json: async () => ({}) })
      const res: any = await route.POST({ headers: new Headers({ 'x-project-token': 't' }), json: async () => body } as any)
      expect(res.status).toBe(403)
      expect(rpc).not.toHaveBeenCalled()
    })
  })
})
