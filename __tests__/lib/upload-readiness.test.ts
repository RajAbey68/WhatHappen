/**
 * Regression tests for the hermes-ingest premature-claim race.
 *
 * Incident 2026-11-30: a 470 MiB upload was rejected by the 50 MiB storage cap,
 * but the worker claimed the `pending` session within 3 s and stamped
 * `Download failed: Object not found`, masking the real cause. The worker must
 * never claim a session whose object has not landed, and must never blame the
 * download for an upload that has not happened yet.
 */
import {
  decideClaim,
  splitStoragePath,
  missingObjectMessage,
  DEFAULT_UPLOAD_GRACE_MS,
} from '@/lib/upload-readiness'

describe('decideClaim', () => {
  it('claims immediately when the object exists', () => {
    expect(decideClaim({ objectExists: true, ageMs: 0 })).toBe('claim')
    expect(decideClaim({ objectExists: true, ageMs: 10 * 24 * 3600_000 })).toBe('claim')
  })

  it('waits while a fresh upload may still be in flight', () => {
    expect(decideClaim({ objectExists: false, ageMs: 0 })).toBe('wait')
    expect(decideClaim({ objectExists: false, ageMs: 2_000 })).toBe('wait')
  })

  it('fails only once the grace window has fully elapsed', () => {
    const grace = DEFAULT_UPLOAD_GRACE_MS
    expect(decideClaim({ objectExists: false, ageMs: grace - 1 })).toBe('wait')
    expect(decideClaim({ objectExists: false, ageMs: grace })).toBe('fail')
    expect(decideClaim({ objectExists: false, ageMs: grace + 1 })).toBe('fail')
  })

  it('honours a custom grace window', () => {
    expect(decideClaim({ objectExists: false, ageMs: 5_000, graceMs: 10_000 })).toBe('wait')
    expect(decideClaim({ objectExists: false, ageMs: 10_000, graceMs: 10_000 })).toBe('fail')
  })

  it('never fails a session whose age is unknown', () => {
    expect(decideClaim({ objectExists: false, ageMs: Number.NaN })).toBe('wait')
  })
})

describe('splitStoragePath', () => {
  it('splits a nested storage path into dir and file name', () => {
    expect(splitStoragePath('proj/sess/WhatsApp Chat.zip')).toEqual({
      dir: 'proj/sess',
      name: 'WhatsApp Chat.zip',
    })
  })

  it('handles a path with no directory', () => {
    expect(splitStoragePath('file.zip')).toEqual({ dir: '', name: 'file.zip' })
  })
})

describe('missingObjectMessage', () => {
  it('states that the upload never arrived and points at the size limit', () => {
    const msg = missingObjectMessage(6 * 3600_000)
    expect(msg).toMatch(/never arrived/i)
    expect(msg).toMatch(/6h|6 hours/i)
    expect(msg).toMatch(/size limit/i)
  })

  it('never reuses the misleading storage error wording', () => {
    expect(missingObjectMessage(3600_000)).not.toMatch(/Object not found/)
    expect(missingObjectMessage(Number.NaN)).not.toMatch(/Object not found/)
  })
})
