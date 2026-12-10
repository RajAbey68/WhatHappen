/**
 * Import size limits shared by the upload route and the client upload flow.
 * Kept in one module so the cap and its user-facing copy cannot drift.
 */
export const MAX_IMPORT_MESSAGES = 50_000

export function messageLimitError(count: number): string {
  return `Import exceeds ${MAX_IMPORT_MESSAGES.toLocaleString('en-GB')} messages (received ${count.toLocaleString('en-GB')})`
}

export function messageLimitBody(count: number) {
  return {
    success: false as const,
    error: messageLimitError(count),
    limit: MAX_IMPORT_MESSAGES,
    count,
  }
}
