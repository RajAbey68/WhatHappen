import { NextResponse } from "next/server"

export const runtime = "nodejs"

export async function GET() {
  return NextResponse.json({ status: "ok", timestamp: Date.now(), components: { app: "online", uploadLimits: "configured", uploadUrl: "auth_gated" } }, { headers: { "Cache-Control": "no-store" } })
}
