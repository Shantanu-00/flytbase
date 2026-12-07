import { NextResponse } from "next/server";
import { queryFrames } from "@/lib/db/queries";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const frames = await queryFrames({
      q: url.searchParams.get("q") ?? undefined,
      objectCategory: url.searchParams.get("object") ?? undefined,
      zone: url.searchParams.get("zone") ?? undefined,
      from: url.searchParams.get("from") ?? undefined,
      to: url.searchParams.get("to") ?? undefined,
      missionId: url.searchParams.get("missionId") ?? undefined,
    });
    return NextResponse.json({ frames });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to query frames";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
