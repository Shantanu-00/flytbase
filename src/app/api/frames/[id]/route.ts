import { and, asc, eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import {
  alerts,
  curatedLogs,
  frameIndex,
  missions,
  systemLogs,
} from "@/lib/db/schema";

/**
 * Full analysis trail for one indexed frame: the frame row, every pipeline step logged for it
 * (selector → telemetry → Stage 1 → context → index → Stage 2), and what it produced.
 */
export async function GET(
  _req: Request,
  { params }: RouteContext<"/api/frames/[id]">,
) {
  const { id } = await params;
  const frameId = Number.parseInt(id, 10);
  if (!Number.isInteger(frameId) || frameId <= 0) {
    return Response.json({ error: "Invalid frame id" }, { status: 400 });
  }

  try {
    const db = getDb();
    const [frame] = await db
      .select()
      .from(frameIndex)
      .where(eq(frameIndex.id, frameId));

    if (!frame) {
      return Response.json({ error: "Frame not found" }, { status: 404 });
    }

    const [[mission], steps, frameAlerts, frameCurated] = await Promise.all([
      db
        .select({
          id: missions.id,
          clipId: missions.clipId,
          title: missions.title,
        })
        .from(missions)
        .where(eq(missions.id, frame.missionId)),
      db
        .select()
        .from(systemLogs)
        .where(
          and(
            eq(systemLogs.missionId, frame.missionId),
            eq(systemLogs.frameNumber, frame.frameNumber),
          ),
        )
        .orderBy(asc(systemLogs.id)),
      db.select().from(alerts).where(eq(alerts.frameId, frame.id)),
      db.select().from(curatedLogs).where(eq(curatedLogs.linkedFrameId, frame.id)),
    ]);

    return Response.json({
      frame,
      mission: mission ?? null,
      steps,
      alerts: frameAlerts,
      curatedLogs: frameCurated,
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to load frame analysis";
    return Response.json({ error: message }, { status: 500 });
  }
}
