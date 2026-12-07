import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { missions, systemLogs } from "@/lib/db/schema";
import { createEmptyClipContext } from "@/lib/agent/context";
import {
  enforceRateLimit,
  RATE_LIMIT_CONFIG,
} from "@/lib/security/rate-limit";

const StartMissionSchema = z.object({
  clipId: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  droneId: z.string().min(1).max(80),
  zone: z.string().min(1).max(60),
  startedAtSim: z.string().min(1).max(64),
});

export async function POST(req: Request) {
  try {
    const guard = await enforceRateLimit({
      req,
      namespace: "mission_start",
      actionLabel: "patrol simulations",
      ...RATE_LIMIT_CONFIG.MISSION_START,
    });
    if (!guard.allowed) {
      return guard.response;
    }

    const body = StartMissionSchema.parse(await req.json());
    const db = getDb();
    const initialContext = createEmptyClipContext();

    const [created] = await db
      .insert(missions)
      .values({
        clipId: body.clipId,
        title: body.title,
        droneId: body.droneId,
        zone: body.zone,
        startedAtSim: body.startedAtSim,
        status: "RUNNING",
        contextSnapshot: initialContext,
      })
      .returning();

    const [startLog] = await db
      .insert(systemLogs)
      .values({
        missionId: created.id,
        frameNumber: 0,
        stepType: "CONTEXT",
        message: `Initialized isolated 3-tier context for mission "${body.title}" (${body.zone} @ ${body.startedAtSim})`,
        metadata: { clipId: body.clipId, droneId: body.droneId },
      })
      .returning();

    return NextResponse.json(
      {
        mission: created,
        context: initialContext,
        initialLog: startLog,
      },
      { headers: guard.headers },
    );
  } catch (err) {
    const message =
      err instanceof z.ZodError
        ? `Invalid mission: ${err.issues.map((i) => `${i.path.join(".")} — ${i.message}`).join("; ")}`
        : err instanceof Error
          ? err.message
          : "Failed to start mission";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
