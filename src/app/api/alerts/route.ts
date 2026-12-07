import { NextResponse } from "next/server";
import { queryAlerts } from "@/lib/db/queries";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const rows = await queryAlerts({
      severity: url.searchParams.get("severity") ?? undefined,
      missionId: url.searchParams.get("missionId") ?? undefined,
    });
    return NextResponse.json({ alerts: rows });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to load alerts";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
