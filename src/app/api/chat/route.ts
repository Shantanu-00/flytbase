import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  isStepCount,
  streamText,
  tool,
  toUIMessageStream,
  type UIMessage,
} from "ai";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getSummaryAndChatModel } from "@/lib/agent/bedrock";
import { formatSitePlanForPrompt, ZONE_IDS } from "@/lib/site/site-plan";
import {
  queryAlerts,
  queryEntitySightings,
  queryFrames,
  queryMissionsAndLogs,
} from "@/lib/db/queries";
import { desc } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { missions } from "@/lib/db/schema";
import { formatDayMemoryForPrompt, loadDayMemory } from "@/lib/agent/day-memory";
import { operationalDay } from "@/lib/video/telemetry";
import { entityTag } from "@/lib/agent/entity-tags";
import { zoomForFrame } from "@/lib/vision/zoom-frame";
import {
  enforceRateLimit,
  RATE_LIMIT_CONFIG,
} from "@/lib/security/rate-limit";

export const maxDuration = 90;

export async function POST(req: Request) {
  const guard = await enforceRateLimit({
    req,
    namespace: "chat_analyst",
    actionLabel: "Side Chat Q&A",
    ...RATE_LIMIT_CONFIG.CHAT,
  });
  if (!guard.allowed) {
    return guard.response;
  }

  let body: { messages?: UIMessage[] };
  try {
    body = (await req.json()) as { messages?: UIMessage[] };
  } catch {
    return NextResponse.json(
      { error: "Invalid chat request payload." },
      { status: 400 },
    );
  }

  const incomingMessages = Array.isArray(body.messages) ? body.messages : [];
  if (incomingMessages.length === 0) {
    return NextResponse.json(
      { error: "Please enter a non-empty question for the analyst agent." },
      { status: 400 },
    );
  }

  // Cap conversation window & prompt length to protect Bedrock token quotas
  const trimmedMessages = incomingMessages.slice(
    -RATE_LIMIT_CONFIG.CHAT.maxMessages,
  );
  const lastMsg = trimmedMessages[trimmedMessages.length - 1];
  const lastText =
    lastMsg?.parts
      ?.filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join(" ") ?? "";

  if (!lastText.trim()) {
    return NextResponse.json(
      { error: "Please enter a non-empty question for the analyst agent." },
      { status: 400 },
    );
  }

  if (lastText.length > RATE_LIMIT_CONFIG.CHAT.maxPromptChars) {
    return NextResponse.json(
      {
        error: `Question exceeds ${RATE_LIMIT_CONFIG.CHAT.maxPromptChars} characters. Please keep queries concise.`,
      },
      { status: 400 },
    );
  }

  const origin = new URL(req.url).origin;
  const tools = {
      get_day_memory: tool({
        description:
          "The agent's cross-patrol memory for one operational day (06:00 to 06:00): every patrol in order, every resolved identity (V1, P1...) with which patrols it appeared in, and all alerts raised that day. Use this first for questions like 'was this vehicle here earlier?' or 'what happened today?'.",
        inputSchema: z.object({
          operationalDay: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .optional()
            .describe("YYYY-MM-DD. Defaults to the day of the most recent patrol."),
        }),
        execute: async ({ operationalDay: requested }) => {
          const db = getDb();
          let day = requested;
          if (!day) {
            const [latest] = await db
              .select({ startedAtSim: missions.startedAtSim })
              .from(missions)
              .orderBy(desc(missions.startedAtSim))
              .limit(1);
            if (!latest) return { memory: "No patrols recorded yet." };
            day = operationalDay(latest.startedAtSim);
          }
          const mem = await loadDayMemory(db, day);
          return {
            memory: formatDayMemoryForPrompt(mem, { currentMissionId: "", entityKeysInFrame: [] }),
          };
        },
      }),
      zoom_on_object: tool({
        description:
          "Zoom in on an object in a patrol video using SAM 3.1 segmentation (e.g. a vehicle's license plate). Tracks the object through the whole clip of the given frame and shows the operator a magnified video of it.",
        inputSchema: z.object({
          frameId: z.number().int().describe("An indexed frame id where the object is visible."),
          target: z
            .string()
            .min(2)
            .max(60)
            .describe("Short noun phrase naming ONE thing, e.g. 'license plate', 'person', 'pickup truck'."),
        }),
        execute: async ({ frameId, target }) => {
          const samGuard = await enforceRateLimit({
            req,
            namespace: "sam_zoom",
            actionLabel: "SAM 3.1 zoom",
            ...RATE_LIMIT_CONFIG.SAM_ZOOM,
          });
          if (!samGuard.allowed) {
            throw new Error(
              `SAM 3.1 zoom limit reached; try again in ${samGuard.result.retryAfterSeconds}s.`,
            );
          }
          return zoomForFrame(frameId, target, origin);
        },
        // The UI gets the full per-frame track; the model only needs the gist.
        toModelOutput: ({ output }) => ({
          type: "json",
          value: {
            frameId: output.frameId,
            target: output.target,
            mode: output.mode,
            found: output.track.length > 0,
            framesTracked: output.track.length,
            objectsMatched: output.objectCount,
            visibleFromSec: output.track[0] ? +(output.track[0].f / output.fps).toFixed(1) : null,
            visibleToSec: output.track.at(-1) ? +(output.track.at(-1)!.f / output.fps).toFixed(1) : null,
            bestConfidence: output.track.reduce((m, p) => Math.max(m, p.c ?? 0), 0) || null,
            typicalSizePx: output.track[0]
              ? `${output.track[Math.floor(output.track.length / 2)].x2 - output.track[Math.floor(output.track.length / 2)].x1}x${output.track[Math.floor(output.track.length / 2)].y2 - output.track[Math.floor(output.track.length / 2)].y1} of ${output.width}x${output.height}`
              : null,
          },
        }),
      }),
      search_frames: tool({
        description:
          "Search indexed drone frames by keyword/object (e.g. 'truck', 'ford', 'person'), zone, time range, or missionId.",
        inputSchema: z.object({
          query: z
            .string()
            .optional()
            .describe("Keywords such as 'truck', 'ford', 'person', 'loitering'."),
          objectCategory: z
            .enum(["vehicle", "person", "animal", "package", "other"])
            .optional(),
          zone: z
            .enum(ZONE_IDS)
            .optional(),
          fromTimestamp: z.string().optional(),
          toTimestamp: z.string().optional(),
          missionId: z.string().optional(),
        }),
        execute: async ({
          query,
          objectCategory,
          zone,
          fromTimestamp,
          toTimestamp,
          missionId,
        }) => {
          const rows = await queryFrames({
            q: query,
            objectCategory,
            zone,
            from: fromTimestamp,
            to: toTimestamp,
            missionId,
            limit: 200,
          });
          // Keep the answer small but never hide that frames were dropped: sample evenly across time.
          const MAX_RETURNED = 40;
          const step = rows.length > MAX_RETURNED ? rows.length / MAX_RETURNED : 1;
          const shown =
            step === 1 ? rows : Array.from({ length: MAX_RETURNED }, (_, i) => rows[Math.floor(i * step)]);

          return {
            totalMatches: rows.length,
            returned: shown.length,
            note:
              shown.length < rows.length
                ? `Showing ${shown.length} of ${rows.length} matches, sampled evenly across the day. Narrow by zone, time or missionId for the rest.`
                : undefined,
            frames: shown.map((f) => ({
              frameId: f.id,
              missionId: f.missionId,
              frameNumber: f.frameNumber,
              simulatedTimestamp: f.simulatedTimestamp,
              zone: f.zone,
              sceneCaption: f.sceneCaption,
              objects: f.objects.map((o) => ({
                identity: o.entityKey ? entityTag(o.entityKey) : undefined,
                label: o.label,
                category: o.category,
                activity: o.activity,
              })),
            })),
          };
        },
      }),
      correlate_entity: tool({
        description:
          "Check cross-mission sightings of an entity across the day (e.g., how many times a blue Ford F150 entered today).",
        inputSchema: z.object({
          entityQuery: z
            .string()
            .optional()
            .describe("Entity keyword such as 'ford', 'f150', or 'person'."),
        }),
        execute: async ({ entityQuery }) => {
          const rows = await queryEntitySightings(entityQuery);
          return {
            entities: rows.map((e) => ({
              entityKey: e.entityKey,
              displayLabel: e.displayLabel,
              category: e.category,
              simulatedDate: e.simulatedDate,
              distinctMissionsCount: e.missionIds.length,
              totalFrameSightings: e.sightingCount,
              firstSeenAt: e.firstSeenAt,
              lastSeenAt: e.lastSeenAt,
              zones: e.zones,
            })),
          };
        },
      }),
      get_alerts: tool({
        description:
          "Retrieve raised security alerts, policy rules triggered, reasoning, and operator recommendations.",
        inputSchema: z.object({
          severity: z.enum(["INFO", "MEDIUM", "HIGH", "CRITICAL"]).optional(),
          missionId: z.string().optional(),
        }),
        execute: async ({ severity, missionId }) => {
          const rows = await queryAlerts({ severity, missionId });
          return { alerts: rows };
        },
      }),
      get_missions_and_logs: tool({
        description:
          "Retrieve completed/running drone missions with their 1-sentence AI summaries and curated security logs.",
        inputSchema: z.object({
          missionId: z.string().optional(),
        }),
        execute: async ({ missionId }) => {
          const data = await queryMissionsAndLogs(missionId);
          return {
            missions: data.missions.map((m) => ({
              id: m.id,
              clipId: m.clipId,
              title: m.title,
              zone: m.zone,
              startedAtSim: m.startedAtSim,
              endedAtSim: m.endedAtSim,
              status: m.status,
              oneSentenceSummary: m.oneSentenceSummary,
            })),
            curatedLogs: data.curatedLogs,
          };
        },
      }),
    };

  const result = streamText({
    model: getSummaryAndChatModel(),
    instructions: [
      "You are the FlytBase Drone Security Analyst Chat Assistant.",
      "Always inspect the actual Supabase Postgres index using your tools before answering questions about videos, patrols, vehicles, people, timestamps, or alerts.",
      "Never fabricate frame IDs or timestamps. Cite concrete frame IDs like [Frame #id · HH:MM:SS] when referencing visual evidence so the operator can pull them up on screen.",
      "For anything spanning several patrols (same vehicle earlier, what happened today), call get_day_memory first; identities like V1/P1 are already resolved across patrols.",
      "Answer like a security operator's console: lead with the direct answer in one sentence, then at most 4 short bullet points. No tables unless the operator asks for one. Don't pad with unrelated alerts or caveats.",
      "'The video' or 'the clip' means the most recent patrol unless the operator names another. A vehicle 'entering' or 'visiting' means appearing in a patrol, even if it was already parked when the drone arrived.",
      "When the operator asks to zoom in, read a plate, or look closer at something, call zoom_on_object with the best frame id showing it (find one with search_frames or get_day_memory first if needed) and a short noun phrase target such as 'license plate'. The zoom video is shown to the operator automatically; describe what SAM found in one or two sentences and don't invent plate characters.",
      `The patrolled site has these zones:
${formatSitePlanForPrompt()}`,
    ].join(" "),
    messages: await convertToModelMessages(trimmedMessages, { tools }),
    stopWhen: isStepCount(6),
    tools,
  });

  return createUIMessageStreamResponse({
    stream: toUIMessageStream({ stream: result.stream }),
    headers: guard.headers,
  });
}
