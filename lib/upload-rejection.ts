/**
 * Normalises the many shapes a failed storage PUT can take into one decision.
 *
 * Supabase rejects an over-cap direct upload with HTTP **400** carrying
 * `statusCode: 413` / `code: "EntityTooLarge"` in the body — not a plain 413.
 * The client checked only `response.ok`, so the real reason was invisible.
 */

export type UploadRejectionKind = 'size' | 'other'

export interface UploadRejection {
  kind: UploadRejectionKind
  message: string
}

const SIZE_CODES = new Set(['EntityTooLarge', 'STORAGE_SIZE_LIMIT'])

interface ParsedBody {
  message?: unknown
  error?: unknown
  statusCode?: unknown
  code?: unknown
}

function parseBody(bodyText: string): ParsedBody | null {
  if (!bodyText) return null
  try {
    const parsed = JSON.parse(bodyText)
    return parsed && typeof parsed === 'object' ? (parsed as ParsedBody) : null
  } catch {
    return null
  }
}

function bodyMessage(parsed: ParsedBody | null, bodyText: string): string {
  if (parsed) {
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message
    if (typeof parsed.error === 'string' && parsed.error) return parsed.error
    if (parsed.error && typeof parsed.error === 'object') {
      const nested = (parsed.error as { message?: unknown }).message
      if (typeof nested === 'string' && nested) return nested
    }
  }
  return bodyText ? bodyText.slice(0, 200) : ''
}

export function parseUploadRejection(status: number, bodyText: string): UploadRejection {
  const parsed = parseBody(bodyText)
  const coded = parsed && typeof parsed.code === 'string' ? parsed.code : ''
  const isSize =
    status === 413 ||
    (status === 400 &&
      (parsed?.statusCode === 413 || SIZE_CODES.has(coded)))

  return { kind: isSize ? 'size' : 'other', message: bodyMessage(parsed, bodyText) }
}
