/**
 * @jest-environment node
 */
import fs from 'fs'
import path from 'path'
import { isSendEnabled, guardedSendText, SendDisabledError } from '@/lib/whatsapp-live/send-gate.mjs'
import { drainOutbox, startOutboxDrain } from '@/lib/whatsapp-live/outbox-drain.mjs'

const ROOT = path.resolve(__dirname, '../..')

describe('R6 send gate: fail closed', () => {
  it.each([undefined, '', 'false', 'TRUE', 'True', '1', 'yes', ' true', 'true ', 'on'])(
    'is OFF for %p',
    (v) => {
      expect(isSendEnabled({ WHATHAPPEN_SEND_ENABLED: v })).toBe(false)
    }
  )
  it('is ON only for the exact string "true"', () => {
    expect(isSendEnabled({ WHATHAPPEN_SEND_ENABLED: 'true' })).toBe(true)
  })
  it('defaults to OFF with an empty environment', () => {
    expect(isSendEnabled({})).toBe(false)
  })
  it('guardedSendText refuses and never touches the manager when OFF', async () => {
    const manager = { sendText: jest.fn() }
    await expect(guardedSendText(manager, '447000000000@s.whatsapp.net', 'x', {})).rejects.toBeInstanceOf(SendDisabledError)
    expect(manager.sendText).not.toHaveBeenCalled()
  })
  it('guardedSendText sends when exactly "true"', async () => {
    const manager = { sendText: jest.fn().mockResolvedValue(undefined) }
    await guardedSendText(manager, '447000000000@s.whatsapp.net', 'x', { WHATHAPPEN_SEND_ENABLED: 'true' })
    expect(manager.sendText).toHaveBeenCalledTimes(1)
  })
})

describe('R6 outbox drain', () => {
  const makeDeps = () => {
    const from = jest.fn()
    return {
      supabase: { from },
      manager: { getStatus: () => ({ status: 'open' }), sendText: jest.fn() },
      log: jest.fn(),
      logError: jest.fn(),
    }
  }
  it('does not schedule anything when OFF', () => {
    const deps = makeDeps()
    const setIntervalFn = jest.fn()
    const handle = startOutboxDrain(deps, { env: {}, setIntervalFn })
    expect(handle).toBeNull()
    expect(setIntervalFn).not.toHaveBeenCalled()
  })
  it('does not schedule for near-miss values', () => {
    const setIntervalFn = jest.fn()
    for (const v of ['TRUE', '1', 'yes', ' true']) {
      expect(startOutboxDrain(makeDeps(), { env: { WHATHAPPEN_SEND_ENABLED: v }, setIntervalFn })).toBeNull()
    }
    expect(setIntervalFn).not.toHaveBeenCalled()
  })
  it('drainOutbox is a no-op when OFF even if called directly: no DB read, no send', async () => {
    const deps = makeDeps()
    const res = await drainOutbox(deps, {})
    expect(res).toEqual({ skipped: 'disabled' })
    expect(deps.supabase.from).not.toHaveBeenCalled()
    expect(deps.manager.sendText).not.toHaveBeenCalled()
  })
  it('schedules when exactly "true"', () => {
    const setIntervalFn = jest.fn().mockReturnValue(123)
    const handle = startOutboxDrain(makeDeps(), { env: { WHATHAPPEN_SEND_ENABLED: 'true' }, setIntervalFn })
    expect(handle).toBe(123)
    expect(setIntervalFn).toHaveBeenCalledTimes(1)
  })
})

describe('R6 send route returns 403 when OFF', () => {
  const OLD = process.env.WHATHAPPEN_SEND_ENABLED
  afterEach(() => {
    if (OLD === undefined) delete process.env.WHATHAPPEN_SEND_ENABLED
    else process.env.WHATHAPPEN_SEND_ENABLED = OLD
  })
  it.each(['POST', 'GET'] as const)('%s -> 403 before any auth, parse or DB work', async (method) => {
    delete process.env.WHATHAPPEN_SEND_ENABLED
    jest.resetModules()
    const getServiceClient = jest.fn()
    jest.doMock('@/lib/auth', () => ({ getServiceClient }))
    const route = await import('@/app/api/whatsapp-send/route')
    const req: any = { headers: new Headers(), url: 'http://localhost/api/whatsapp-send?projectId=x', json: jest.fn() }
    const res = await (route as any)[method](req)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ enabled: false })
    expect(req.json).not.toHaveBeenCalled()
    expect(getServiceClient).not.toHaveBeenCalled()
  })
})

describe('R6 every send call site goes through the gate', () => {
  const SCAN_DIRS = ['app', 'lib', 'scripts', 'components', 'src']
  const SKIP = new Set(['node_modules', '.next', '__tests__'])
  function walk(dir: string, out: string[] = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p, out)
      else if (/\.(mjs|cjs|js|jsx|ts|tsx)$/.test(e.name)) out.push(p)
    }
    return out
  }
  it('raw ".sendText(", ".sendMessage(" and ".relayMessage(" appear only inside send-gate.mjs', () => {
    const offenders: string[] = []
    for (const d of SCAN_DIRS) {
      const abs = path.join(ROOT, d)
      if (!fs.existsSync(abs)) continue
      for (const f of walk(abs)) {
        const rel = path.relative(ROOT, f)
        if (rel === path.join('lib', 'whatsapp-live', 'send-gate.mjs')) continue
        if (/\.(sendText|sendMessage|relayMessage)\s*\(/.test(fs.readFileSync(f, 'utf8'))) offenders.push(rel)
      }
    }
    expect(offenders).toEqual([])
  })
  it('the only writer to whatsapp_outbox from the app is the gated route', () => {
    const writers: string[] = []
    for (const d of SCAN_DIRS) {
      const abs = path.join(ROOT, d)
      if (!fs.existsSync(abs)) continue
      for (const f of walk(abs)) {
        const t = fs.readFileSync(f, 'utf8')
        if (/from\(\s*['"]whatsapp_outbox['"]\s*\)\s*\.\s*insert/.test(t)) writers.push(path.relative(ROOT, f))
      }
    }
    expect(writers).toEqual([path.join('app', 'api', 'whatsapp-send', 'route.ts')])
  })
  it('ecosystem.config.cjs leaves sending off', () => {
    const cfg = require(path.join(ROOT, 'ecosystem.config.cjs'))
    const env = cfg.apps.find((a: any) => a.name === 'whatsapp-live-sync').env
    expect(env.WHATHAPPEN_SEND_ENABLED).toBe('false')
  })
})
