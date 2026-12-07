import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import {
  alerts,
  curatedLogs,
  entitySightings,
  frameIndex,
  missions,
  systemLogs,
} from "@/lib/db/schema";

export async function POST() {
  try {
    const db = getDb();
    // Deliberately excludes `rateLimits` so Reset Simulation cannot bypass backend rate limits.
    await db.transaction(async (tx) => {
      await tx.delete(systemLogs);
      await tx.delete(curatedLogs);
      await tx.delete(alerts);
      await tx.delete(entitySightings);
      await tx.delete(frameIndex);
      await tx.delete(missions);
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to reset simulation";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
