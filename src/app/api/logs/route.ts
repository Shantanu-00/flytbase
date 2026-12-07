import { NextResponse } from "next/server";
import { queryEntitySightings, queryMissionsAndLogs } from "@/lib/db/queries";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const missionId = url.searchParams.get("missionId") ?? undefined;
    const [data, entities] = await Promise.all([
      queryMissionsAndLogs(missionId),
      queryEntitySightings(),
    ]);
    return NextResponse.json({ ...data, entitySightings: entities });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to load logs";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
