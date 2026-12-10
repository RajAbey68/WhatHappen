#!/usr/bin/env node
/**
 * Post-deploy browser smoke test — standard part of the test framework.
 *
 * Loads the real production page in headless Chromium, unlocks the archive,
 * uploads a tiny chat.txt through the actual UI, asserts the completion API
 * returns 200, then deletes what it inserted. Fails on any page error,
 * chunk-load failure or "X is not defined" console error.
 *
 * The UI auto-selects a project; SMOKE_PROJECT_ID pins it to the throwaway
 * Test Project so production archives are never written.
 */
import fs from 'node:fs'
import { chromium } from 'playwright'
import { createRequire } from 'node:module'
const require = createRequire('/root/WhatHappen/package.json')
const { createClient } = require('@supabase/supabase-js')

const APP_URL = process.env.APP_URL || 'http://127.0.0.1:3000'
const env = Object.fromEntries(
  fs.existsSync('/root/WhatHappen/.env')
    ? fs.readFileSync('/root/WhatHappen/.env', 'utf8').split(/\r?\n/)
        .filter(l => l.includes('=') && !l.trim().startsWith('#'))
        .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')] })
    : []
)
const PASSPHRASES = [...new Set([process.env.SMOKE_PASSPHRASE || env.PROJECT_PASSPHRASE || '', 'SHANNON', 'Shannon'].filter(Boolean))]
const PROJECT_ID = process.env.SMOKE_PROJECT_ID || '72eeeae8-b475-407d-864c-fb5fe593a794' // Test Project
const startedAt = new Date().toISOString()
const failures = []
const hardConsole = []

const sb = env.NEXT_PUBLIC_SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY
  ? createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
  : null

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
const page = await (await browser.newContext()).newPage()
page.on('pageerror', err => failures.push(`pageerror: ${err.message}`))
page.on('console', msg => {
  if (msg.type() !== 'error') return
  if (/is not defined|ChunkLoadError|Hydration failed|Minified React error/i.test(msg.text())) hardConsole.push(msg.text())
})

async function unlockIfPrompted() {
  const dialog = page.getByRole('dialog').first()
  if (!(await dialog.isVisible().catch(() => false))) return true
  for (const candidate of PASSPHRASES) {
    const pass = dialog.getByPlaceholder('Enter passphrase').first()
    await pass.waitFor({ state: 'visible', timeout: 10000 })
    await pass.fill(candidate)
    const repeat = dialog.getByPlaceholder('Repeat passphrase').first()
    if (await repeat.isVisible().catch(() => false)) await repeat.fill(candidate)
    await dialog.locator('form').evaluate(f => f.requestSubmit())
    try { await dialog.waitFor({ state: 'hidden', timeout: 12000 }); return true } catch {}
  }
  return false
}

let exitCode = 0
try {
  // Pin the throwaway project before the app boots.
  await page.addInitScript(id => localStorage.setItem('whathappen-last-project-id', id), PROJECT_ID)
  const res = await page.goto(APP_URL, { waitUntil: 'domcontentloaded', timeout: 20000 })
  if (!res || !res.ok()) throw new Error(`page load failed: ${res?.status()}`)
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})

  if (!(await unlockIfPrompted())) throw new Error('could not unlock the archive (no passphrase candidate accepted)')

  const completionPromise = page.waitForResponse(
    r => r.url().includes('/api/process-whatsapp-inapp') && r.request().method() === 'POST',
    { timeout: 90000 }
  ).catch(() => null)

  const input = page.locator('input[type=file]').first()
  await input.waitFor({ state: 'attached', timeout: 20000 })
  await input.setInputFiles({
    name: 'smoke_chat.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('[11/29/2026, 10:00:00 AM] Smoke Bot: deploy smoke test message\n[11/29/2026, 10:01:00 AM] Smoke Bot: second line\n'),
  })

  const completion = await completionPromise
  if (!completion) throw new Error('no /api/process-whatsapp-inapp response after upload')
  if (completion.status() !== 200) throw new Error(`completion returned ${completion.status()}: ${(await completion.text()).slice(0, 200)}`)
  if (failures.length || hardConsole.length) throw new Error(`browser errors: ${[...failures, ...hardConsole].join(' | ')}`)

  console.log('SMOKE OK: page loaded, archive unlocked, upload completed (200), no runtime errors')
} catch (err) {
  exitCode = 1
  console.error(`SMOKE FAIL: ${err.message}`)
  for (const f of [...failures, ...hardConsole]) console.error(`  - ${f}`)
} finally {
  // Clean up the smoke rows so repeated runs stay idempotent.
  if (sb) {
    try {
      await sb.from('messages').delete().eq('project_id', PROJECT_ID).gte('created_at', startedAt)
      const { count } = await sb.from('messages').select('id', { count: 'exact', head: true }).eq('project_id', PROJECT_ID)
      await sb.from('projects').update({ message_count: count ?? 0 }).eq('id', PROJECT_ID)
    } catch (e) { console.error(`SMOKE cleanup warning: ${e.message}`) }
  }
  await browser.close()
  process.exit(exitCode)
}
