import { parseUploadRejection } from '@/lib/upload-rejection'

describe('parseUploadRejection', () => {
  it('treats a plain 413 as a size rejection', () => {
    const r = parseUploadRejection(413, '')
    expect(r.kind).toBe('size')
  })

  it('treats Supabase 400 + statusCode 413 as a size rejection', () => {
    const body = JSON.stringify({
      statusCode: 413,
      error: 'Payload too large',
      message: 'The object exceeded the maximum allowed size',
      code: 'EntityTooLarge',
    })
    const r = parseUploadRejection(400, body)
    expect(r.kind).toBe('size')
    expect(r.message).toBe('The object exceeded the maximum allowed size')
  })

  it('recognises the app STORAGE_SIZE_LIMIT code', () => {
    const body = JSON.stringify({ error: 'too big', code: 'STORAGE_SIZE_LIMIT' })
    expect(parseUploadRejection(413, body).kind).toBe('size')
  })

  it('treats an ordinary 500 as other and keeps the text', () => {
    const r = parseUploadRejection(500, 'Internal error')
    expect(r.kind).toBe('other')
    expect(r.message).toBe('Internal error')
  })

  it('handles non-JSON bodies without throwing', () => {
    expect(parseUploadRejection(400, '<html>nope</html>')).toEqual({
      kind: 'other',
      message: '<html>nope</html>',
    })
  })

  it('extracts a nested error.message', () => {
    const body = JSON.stringify({ error: { message: 'nested boom' } })
    expect(parseUploadRejection(400, body).message).toBe('nested boom')
  })
})
