import { asc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import {
  alerts,
  curatedLogs,
  frameIndex,
  missions,
  systemLogs,
} from "@/lib/db/schema";
import { generateClipSummary } from "@/lib/agent/summarizer";
import {
  enforceRateLimit,
  RATE_LIMIT_CONFIG,
} from "@/lib/security/rate-limit";

const CompleteSchema = z.object({
  missionId: z.string().uuid(),
  endedAtSim: z.string().min(1),
});

export async function POST(req: Request) {
  try {
    const guard = await enforceRateLimit({
      req,
      namespace: "mission_complete",
      actionLabel: "mission summarization",
      ...RATE_LIMIT_CONFIG.MISSION_COMPLETE,
    });
    if (!guard.allowed) {
      return guard.response;
    }

    const body = CompleteSchema.parse(await req.json());
    const db = getDb();

    const [mission] = await db
      .select()
      .from(missions)
      .where(eq(missions.id, body.missionId));

    if (!mission) {
      return NextResponse.json({ error: "Mission not found" }, { status: 404 });
    }

    // Idempotent guard: prevent repeated summarization calls on an already-completed mission
    if (mission.status === "COMPLETED") {
      return NextResponse.json(
        { mission, curatedLog: null, systemLog: null },
        { headers: guard.headers },
      );
    }

    const [frames, missionAlerts, existingCurated] = await Promise.all([
      db
        .select()
        .from(frameIndex)
        .where(eq(frameIndex.missionId, mission.id))
        .orderBy(asc(frameIndex.frameNumber)),
      db.select().from(alerts).where(eq(alerts.missionId, mission.id)),
      db.select().from(curatedLogs).where(eq(curatedLogs.missionId, mission.id)),
    ]);

    const summary = await generateClipSummary({
      title: mission.title,
      zone: mission.zone,
      startedAtSim: mission.startedAtSim,
      runningNarrative: mission.contextSnapshot?.runningNarrative ?? "",
      frameCaptions: frames.map((f) => f.sceneCaption),
      alertsRaised: missionAlerts.map((a) => ({
        severity: a.severity,
        title: a.title,
      })),
    });

    const [updatedMission] = await db
      .update(missions)
      .set({
        endedAtSim: body.endedAtSim,
        status: "COMPLETED",
        oneSentenceSummary: summary.oneSentenceSummary,
      })
      .where(eq(missions.id, mission.id))
      .returning();

    let createdCurated = null;
    if (existingCurated.length === 0) {
      const [inserted] = await db
        .insert(curatedLogs)
        .values({
          missionId: mission.id,
          simulatedTimestamp: mission.startedAtSim,
          zone: mission.zone,
          category: summary.curatedCategory,
          summary: summary.curatedClosingSummary,
          linkedFrameId: frames[0]?.id ?? null,
        })
        .returning();
      createdCurated = inserted;
    }

    const [sumLog] = await db
      .insert(systemLogs)
      .values({
        missionId: mission.id,
        frameNumber: frames.length,
        stepType: "SUMMARIZER",
        message: `Generated 1-sentence clip summary: ${summary.oneSentenceSummary}`,
      })
      .returning();

    return NextResponse.json(
      {
        mission: updatedMission,
        curatedLog: createdCurated,
        systemLog: sumLog,
      },
      { headers: guard.headers },
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to complete mission";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
