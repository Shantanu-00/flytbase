import { NextResponse } from "next/server";
import { z } from "zod";
import { enforceRateLimit, RATE_LIMIT_CONFIG } from "@/lib/security/rate-limit";
import { zoomForFrame } from "@/lib/vision/zoom-frame";

export const maxDuration = 60;

const BodySchema = z.object({
  frameId: z.number().int().positive(),
  target: z.string().min(2).max(60).default("license plate"),
});

/** Runs SAM 3.1 for one indexed frame's clip and returns the tracked boxes for the zoom player. */
export async function POST(req: Request) {
  const guard = await enforceRateLimit({
    req,
    namespace: "sam_zoom",
    actionLabel: "SAM 3.1 zoom",
    ...RATE_LIMIT_CONFIG.SAM_ZOOM,
  });
  if (!guard.allowed) return guard.response;

  const parsed = BodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Send { frameId, target }." }, { status: 400 });
  }
  try {
    const result = await zoomForFrame(parsed.data.frameId, parsed.data.target, new URL(req.url).origin);
    return NextResponse.json(result, { headers: guard.headers });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Zoom failed" },
      { status: 502 },
    );
  }
}
