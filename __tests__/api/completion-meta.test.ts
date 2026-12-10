import { recomputeProjectMetadata } from '@/lib/processWhatsapp'

type Row = { occurred_at: string }

function fakeDb(opts: {
  count?: number | null
  countError?: any
  first?: Row[]
  last?: Row[]
  existing?: any
  updateError?: any
}) {
  const updates: any[] = []
  const db = {
    from(table: string) {
      if (table === 'messages') {
        return {
          select(cols: string, selectOpts?: any) {
            if (cols === 'id') {
              return {
                eq: async () => ({
                  count: opts.countError ? null : (opts.count === undefined ? 0 : opts.count),
                  error: opts.countError ?? null,
                }),
              }
            }
            const chain: any = {
              eq: () => chain,
              not: () => chain,
              order: (_col: string, o: { ascending: boolean }) => ({
                limit: async () => ({
                  data: o.ascending ? opts.first ?? [] : opts.last ?? [],
                  error: null,
                }),
              }),
            }
            return chain
          },
        }
      }
      if (table === 'projects') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: opts.existing ?? null, error: null }),
            }),
          }),
          update: (payload: any) => {
            updates.push(payload)
            return { eq: async () => ({ error: opts.updateError ?? null }) }
          },
        }
      }
      throw new Error('unexpected table ' + table)
    },
  }
  return { db, updates }
}

const PROJECT = '7ba94f4c-fb4e-4ee4-bc90-19984c5a8b59'
const analysis = { sentiment: { positive: 1, negative: 0, neutral: 0 }, keywords: ['k'], insights: ['i'], participants: ['alice', 'Bob', 'System'] }

describe('recomputeProjectMetadata', () => {
  test('uses the DB COUNT and min/max occurred_at, merges participants, preserves analysis rules', async () => {
    const { db, updates } = fakeDb({
      count: 11541,
      first: [{ occurred_at: '2025-08-23T05:34:36.000Z' }],
      last: [{ occurred_at: '2026-10-06T19:32:54.000Z' }],
      existing: { participants: ['Alice', 'Carol'], analysis: { keywords: ['old'], insights: ['old'] } },
    })
    const err = await recomputeProjectMetadata(db as any, PROJECT, analysis as any)
    expect(err).toBeNull()
    expect(updates).toHaveLength(1)
    const u = updates[0]
    expect(u.message_count).toBe(11541)
    expect(u.participants).toEqual(['Alice', 'Carol', 'Bob'])
    expect(u.date_range).toEqual({ start: '2025-08-23T05:34:36.000Z', end: '2026-10-06T19:32:54.000Z' })
    expect(u.analysis.keywords).toEqual(['k'])
  })

  test('omits date_range when no non-null occurred_at rows exist', async () => {
    const { db, updates } = fakeDb({ count: 2, existing: { participants: [], analysis: null } })
    const err = await recomputeProjectMetadata(db as any, PROJECT, { ...analysis, participants: [] } as any)
    expect(err).toBeNull()
    expect(updates[0]).not.toHaveProperty('date_range')
  })

  test('returns an error when the count query fails', async () => {
    const { db, updates } = fakeDb({ countError: { message: 'boom' } })
    const err = await recomputeProjectMetadata(db as any, PROJECT, analysis as any)
    expect(err).toBe('Failed to count messages')
    expect(updates).toHaveLength(0)
  })

  test('returns an error when the project update fails', async () => {
    const { db } = fakeDb({ count: 1, updateError: { message: 'nope' }, existing: { participants: [], analysis: null } })
    const err = await recomputeProjectMetadata(db as any, PROJECT, { ...analysis, participants: [] } as any)
    expect(err).toBe('Failed to update project metadata')
  })

  test('treats a null count as an error (never falls back to payload length)', async () => {
    const { db } = fakeDb({ count: null })
    const err = await recomputeProjectMetadata(db as any, PROJECT, analysis as any)
    expect(err).toBe('Failed to count messages')
  })
})
