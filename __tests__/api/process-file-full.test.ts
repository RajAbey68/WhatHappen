import { POST } from '../../app/api/process-file/route'
import { NextRequest } from 'next/server'
import { MAX_IMPORT_MESSAGES, messageLimitError } from '@/lib/import-limits'

jest.mock('mammoth', () => ({ extractRawText: jest.fn() }))
jest.mock('pdf-parse', () => jest.fn())
jest.mock('csv-parse/sync', () => ({ parse: jest.fn() }))
jest.mock('sentiment', () => jest.fn().mockImplementation(() => ({ analyze: jest.fn().mockReturnValue({ score: 0.5, comparative: 0.1 }) })))

function chat(n: number): string {
  return Array.from({ length: n }, (_, i) => `[1/1/2024, 10:${String(i % 60).padStart(2, '0')}:00 AM] Sender ${i % 2}: message ${i}`).join('\n')
}

function request(content: string): NextRequest {
  const formData = new FormData()
  formData.append('file', new File([content], 'chat.txt', { type: 'text/plain' }))
  return { formData: jest.fn().mockResolvedValue(formData), nextUrl: { searchParams: new URLSearchParams() } } as unknown as NextRequest
}

describe('/api/process-file full persistence + cap', () => {
  test('returns every parsed message (no 100-message preview slice)', async () => {
    const res = await POST(request(chat(150)))
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body.data.totalMessages).toBe(150)
    expect(body.data.messages).toHaveLength(150)
    expect(body.data.messages[0].sentiment).toBeUndefined()
    for (const m of body.data.messages) {
      expect(m.source_key).toMatch(/^file_import:[0-9a-f]{24}$/)
      expect(m.source_name).toBe('chat.txt')
      expect(m.conversation_id).toMatch(/^conv_[0-9a-f]{24}$/)
    }
    const second = await (await POST(request(chat(150)))).json()
    expect(second.data.messages[0].source_key).toBe(body.data.messages[0].source_key)
    expect(second.data.messages[0].conversation_id).toBe(body.data.messages[0].conversation_id)
  })

  test('over-limit import fails loudly with 422 and the shared error copy', async () => {
    const count = MAX_IMPORT_MESSAGES + 1
    const res = await POST(request(chat(count)))
    const body = await res.json()
    expect(res.status).toBe(422)
    expect(body.success).toBe(false)
    expect(body.limit).toBe(MAX_IMPORT_MESSAGES)
    expect(body.count).toBe(count)
    expect(body.error).toBe(messageLimitError(count))
  }, 120000)
})
