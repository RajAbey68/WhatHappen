export const HEARTBEAT_INTERVAL_MS: number
export const STALE_AFTER_MS: number
export function workerHealth(row: { last_heartbeat_at?: string | null; status?: string | null } | null | undefined, now?: number): { stale: boolean; ageSeconds: number | null; live: boolean }
export function heartbeatRow(projectId: string, sess: { id: string; phone?: string; status: string }, groups: unknown[], now?: Date): Record<string, unknown>
export function runHeartbeat(deps: { supabase: any; manager: any; projectId: string; conflict: string; logError?: (...a: any[]) => void; now?: () => Date }): Promise<void>
