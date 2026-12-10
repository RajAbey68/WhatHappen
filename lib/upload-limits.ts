/**
 * Single source of truth for the direct-to-storage upload ceiling.
 *
 * Supabase's plan-level per-object limit (50 MiB on the free plan) is the
 * effective ceiling regardless of a bucket's own `file_size_limit`. Keep the
 * constant and its user-facing copy in one place so the server route, the
 * client pre-flight and the error copy cannot drift.
 */

export const DEFAULT_UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024

/** Parse a positive integer env value; anything else yields null. */
export function parsePositiveInt(raw: string | undefined | null): number | null {
  if (raw === undefined || raw === null || raw.trim() === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && Number.isInteger(n) && n > 0 ? n : null
}

/**
 * Resolve the effective direct-storage limit.
 *
 * Server callers pass (or default to) `SUPABASE_MAX_UPLOAD_BYTES`; the client
 * has no access to that env and always receives the value from
 * `GET /api/upload-limits`, falling back to `DEFAULT_UPLOAD_LIMIT_BYTES`.
 */
export function resolveUploadLimit(
  raw: string | undefined | null = process.env.SUPABASE_MAX_UPLOAD_BYTES,
): number {
  return parsePositiveInt(raw) ?? DEFAULT_UPLOAD_LIMIT_BYTES
}

/** One user-facing sentence, derived from the actual limit. */
export function uploadLimitMessage(bytes: number, limit: number): string {
  const mb = (n: number) => (n / 1024 / 1024).toFixed(0)
  return (
    `This file is ${mb(bytes)} MB. Direct storage uploads are limited to ` +
    `${mb(limit)} MB by the current Supabase plan. Upload the chat .txt export ` +
    `(or a zip under ${mb(limit)} MB), or upgrade the Supabase plan.`
  )
}
