import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { frameIndex, missions } from "@/lib/db/schema";
import { zoomOnFrame } from "./sam";

/** Looks up an indexed frame and its clip, then runs SAM 3.1 on it. */
export async function zoomForFrame(frameId: number, target: string, origin: string | null) {
  const db = getDb();
  const [row] = await db
    .select({
      id: frameIndex.id,
      offsetSec: frameIndex.offsetSec,
      thumbnailDataUrl: frameIndex.thumbnailDataUrl,
      clipId: missions.clipId,
    })
    .from(frameIndex)
    .innerJoin(missions, eq(missions.id, frameIndex.missionId))
    .where(eq(frameIndex.id, frameId))
    .limit(1);
  if (!row) throw new Error(`Frame #${frameId} is not in the index.`);
  return zoomOnFrame({
    frameId: row.id,
    clipId: row.clipId,
    offsetSec: row.offsetSec,
    thumbnailDataUrl: row.thumbnailDataUrl,
    target,
    origin,
  });
}
