/**
 * Upload-readiness gate for the hermes-ingest daemon.
 *
 * Root cause (2026-11-30): `upload-url` inserts a session as `pending` with a
 * `storage_path` BEFORE the browser PUTs the bytes. The worker treated
 * `pending` as "ready to download", claimed it within one 3 s poll tick, and
 * wrote `Download failed: Object not found` — masking the real failure (the
 * upload had been rejected by the storage size limit).
 *
 * This module keeps that decision pure and testable: a session is only claimed
 * when its object is actually present, and a missing object is never reported
 * as a download failure.
 */

/** How long a missing object is given to appear before we call the upload dead. */
export const DEFAULT_UPLOAD_GRACE_MS = 6 * 60 * 60 * 1000

export type ClaimDecision = 'claim' | 'wait' | 'fail'

export interface ClaimInput {
  /** Whether the object is listed in the bucket right now. */
  objectExists: boolean
  /** Milliseconds since the session row was created. NaN if unknown. */
  ageMs: number
  /** Override for tests / configuration. */
  graceMs?: number
}

/**
 * Decide what the worker should do with a pending session.
 *
 * - `claim`  — object is there; proceed to download and process.
 * - `wait`   — object not visible yet; skip it this tick without touching the row.
 * - `fail`   — object never arrived within the grace window; record a truthful error.
 */
export function decideClaim({ objectExists, ageMs, graceMs = DEFAULT_UPLOAD_GRACE_MS }: ClaimInput): ClaimDecision {
  if (objectExists) return 'claim'
  // Unknown age must never be upgraded to a terminal failure.
  if (!Number.isFinite(ageMs)) return 'wait'
  return ageMs >= graceMs ? 'fail' : 'wait'
}

/** Split `a/b/c.zip` into its parent folder and file name (storage paths are POSIX). */
export function splitStoragePath(storagePath: string): { dir: string; name: string } {
  const idx = storagePath.lastIndexOf('/')
  if (idx === -1) return { dir: '', name: storagePath }
  return { dir: storagePath.slice(0, idx), name: storagePath.slice(idx + 1) }
}

/**
 * Truthful terminal message for an upload that never landed.
 * Deliberately avoids the old "Object not found" wording, which read like a
 * server-side download defect rather than a rejected upload.
 */
export function missingObjectMessage(ageMs: number): string {
  const hours = Number.isFinite(ageMs) ? Math.max(1, Math.round(ageMs / 3_600_000)) : 6
  return (
    `Upload never arrived: no object was found in storage after ${hours}h. ` +
    `The browser upload was most likely rejected — check the storage file size limit.`
  )
}
