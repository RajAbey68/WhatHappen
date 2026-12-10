import { NextResponse } from 'next/server'
import { resolveUploadLimit } from '@/lib/upload-limits'

export const runtime = 'nodejs'

/**
 * GET /api/upload-limits — the authoritative direct-storage ceiling.
 *
 * The browser cannot read the server-only `SUPABASE_MAX_UPLOAD_BYTES`, so it
 * asks here instead of hard-coding 50 MiB. No caching: a plan/env change must
 * take effect on the next upload.
 */
export async function GET() {
  return NextResponse.json(
    { limit: resolveUploadLimit() },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
