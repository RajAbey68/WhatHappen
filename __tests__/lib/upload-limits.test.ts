import {
  DEFAULT_UPLOAD_LIMIT_BYTES,
  parsePositiveInt,
  resolveUploadLimit,
  uploadLimitMessage,
} from '@/lib/upload-limits'

describe('parsePositiveInt', () => {
  it('accepts positive integers', () => {
    expect(parsePositiveInt('52428800')).toBe(52428800)
    expect(parsePositiveInt('1')).toBe(1)
  })

  it('rejects zero, negatives, fractions, NaN and empty', () => {
    expect(parsePositiveInt('0')).toBeNull()
    expect(parsePositiveInt('-5')).toBeNull()
    expect(parsePositiveInt('1.5')).toBeNull()
    expect(parsePositiveInt('abc')).toBeNull()
    expect(parsePositiveInt('')).toBeNull()
    expect(parsePositiveInt(undefined)).toBeNull()
    expect(parsePositiveInt(null)).toBeNull()
  })
})

describe('resolveUploadLimit', () => {
  it('uses the env value when valid', () => {
    expect(resolveUploadLimit('536870912')).toBe(536870912)
  })

  it('falls back to the 50 MiB default when invalid/absent', () => {
    expect(resolveUploadLimit(undefined)).toBe(DEFAULT_UPLOAD_LIMIT_BYTES)
    expect(resolveUploadLimit('nope')).toBe(DEFAULT_UPLOAD_LIMIT_BYTES)
    expect(resolveUploadLimit('0')).toBe(DEFAULT_UPLOAD_LIMIT_BYTES)
  })
})

describe('uploadLimitMessage', () => {
  it('states both the file size and the limit', () => {
    const msg = uploadLimitMessage(600 * 1024 * 1024, DEFAULT_UPLOAD_LIMIT_BYTES)
    expect(msg).toContain('600 MB')
    expect(msg).toContain('50 MB')
    expect(msg).toMatch(/Supabase plan/i)
  })
})
