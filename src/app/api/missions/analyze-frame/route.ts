import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/lib/db";
import {
  alerts,
  curatedLogs,
  entitySightings,
  frameIndex,
  missions,
  systemLogs,
} from "@/lib/db/schema";
import { advanceClipContext, normalizeClipContext } from "@/lib/agent/context";
import {
  formatDayMemoryForPrompt,
  loadDayMemory,
  loadReidCandidates,
  mergeEntityInto,
} from "@/lib/agent/day-memory";
import {
  assignTracks,
  entityTag,
  matchAgainstDayMemory,
  nextEntityNumber,
  nextReidState,
  mintEntityKey,
} from "@/lib/agent/identity";
import { runVisionObserver } from "@/lib/agent/vision-observer";
import { runPolicyAnalyst } from "@/lib/agent/policy-analyst";
import { isZoneId } from "@/lib/site/site-plan";
import { resolveTelemetryPacket } from "@/lib/video/telemetry";
import {
  enforceRateLimit,
  RATE_LIMIT_CONFIG,
} from "@/lib/security/rate-limit";
import type { DetectedObject, SystemStepType, TrackReidState } from "@/lib/types";

export const maxDuration = 60;

const AnalyzeFrameSchema = z.object({
  missionId: z.string().uuid(),
  frameNumber: z
    .number()
    .int()
    .min(1)
    .max(RATE_LIMIT_CONFIG.ANALYZE_FRAME.maxFramesPerMission),
  sharpnessScore: z.number(),
  sceneDelta: z.number(),
  candidatesEvaluated: z.number().int().positive().max(10),
  candidateScores: z.array(z.number()).max(10).optional(),
  winnerOffsetExact: z.number().optional(),
  imageBase64: z.string().min(10),
  thumbnailDataUrl: z.string().min(10),
  /** Seconds into the clip. Telemetry and clip memory are derived server-side from the mission. */
  offsetSec: z.number().int().min(0).max(3600),
});

function formatSse(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
  );
}

export async function POST(req: Request) {
  let payload: z.infer<typeof AnalyzeFrameSchema>;
  try {
    payload = AnalyzeFrameSchema.parse(await req.json());
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid payload";
    return Response.json({ error: message }, { status: 400 });
  }

  if (
    payload.imageBase64.length > RATE_LIMIT_CONFIG.ANALYZE_FRAME.maxBase64Length ||
    payload.thumbnailDataUrl.length >
      RATE_LIMIT_CONFIG.ANALYZE_FRAME.maxBase64Length
  ) {
    return Response.json(
      {
        error:
          "Frame payload too large. Compress frames under ~550KB before sending.",
        code: "PAYLOAD_TOO_LARGE",
      },
      { status: 413 },
    );
  }

  const guard = await enforceRateLimit({
    req,
    namespace: "analyze_frame",
    actionLabel: "frame vision analysis",
    ...RATE_LIMIT_CONFIG.ANALYZE_FRAME,
  });
  if (!guard.allowed) {
    return guard.response;
  }

  const db = getDb();
  const [mission] = await db
    .select()
    .from(missions)
    .where(eq(missions.id, payload.missionId));

  if (!mission) {
    return Response.json(
      { error: "Mission not found. Start a mission before analyzing frames." },
      { status: 404 },
    );
  }

  if (mission.status !== "RUNNING") {
    return Response.json(
      {
        error:
          "This patrol mission has already completed. Start a new patrol to analyze more frames.",
        code: "MISSION_ALREADY_COMPLETED",
      },
      { status: 409 },
    );
  }

  const [{ value: existingFrameCount }] = await db
    .select({ value: count() })
    .from(frameIndex)
    .where(eq(frameIndex.missionId, payload.missionId));

  if (existingFrameCount >= RATE_LIMIT_CONFIG.ANALYZE_FRAME.maxFramesPerMission) {
    return Response.json(
      {
        error: `Per-clip frame limit reached (${RATE_LIMIT_CONFIG.ANALYZE_FRAME.maxFramesPerMission} frames max per mission).`,
        code: "MISSION_FRAME_CAP",
      },
      { status: 429 },
    );
  }

  const stream = new ReadableStream({
    async start(controller) {
      const pendingLogs: Array<{
        missionId: string;
        frameNumber: number;
        stepType: SystemStepType;
        message: string;
        metadata?: Record<string, unknown>;
      }> = [];

      const emitSystemLog = async (
        stepType: SystemStepType,
        message: string,
        metadata?: Record<string, unknown>,
      ) => {
        const entry = {
          missionId: payload.missionId,
          frameNumber: payload.frameNumber,
          stepType,
          message,
          metadata,
        };
        pendingLogs.push(entry);
        controller.enqueue(
          formatSse("system_log", {
            ...entry,
            createdAt: new Date().toISOString(),
          }),
        );
      };

      // Which pipeline stage is running, so a failure can be attributed and persisted.
      let stage: SystemStepType = "FRAME_SELECTOR";
      try {
        const { frameNumber } = payload;
        if (!isZoneId(mission.zone)) {
          throw new Error(`Mission zone "${mission.zone}" is not on the site plan.`);
        }
        // Server-owned inputs: telemetry from the mission's scenario, memory from the DB snapshot.
        const telemetry = resolveTelemetryPacket(
          {
            clipId: mission.clipId,
            title: mission.title,
            zone: mission.zone,
            startTime: mission.startedAtSim,
            droneId: mission.droneId,
          },
          payload.offsetSec,
        );
        const clipContext = normalizeClipContext(mission.contextSnapshot);

        await emitSystemLog(
          "FRAME_SELECTOR",
          `Selected sharpest of ${payload.candidatesEvaluated} candidates at offset ${telemetry.offsetSec}s (sharpness=${payload.sharpnessScore}, delta=${payload.sceneDelta})`,
          {
            sharpnessScore: payload.sharpnessScore,
            sceneDelta: payload.sceneDelta,
            candidatesEvaluated: payload.candidatesEvaluated,
            candidateScores: payload.candidateScores ?? [payload.sharpnessScore],
            winnerOffsetExact: payload.winnerOffsetExact ?? telemetry.offsetSec,
          },
        );

        await emitSystemLog(
          "TELEMETRY",
          `Synced ${telemetry.droneId} · ${telemetry.zone} (${telemetry.zoneName}) · ${telemetry.simulatedTimestamp} · operational day ${telemetry.operationalDay} · alt=${telemetry.altitudeM}m`,
        );

        // Previous analysed frame of this clip: lets Stage 1 compare subjects visually.
        const [previousFrame] = await db
          .select({ thumbnailDataUrl: frameIndex.thumbnailDataUrl })
          .from(frameIndex)
          .where(eq(frameIndex.missionId, mission.id))
          .orderBy(desc(frameIndex.frameNumber))
          .limit(1);

        stage = "VISION_OBSERVER";
        const visionStartedAt = Date.now();
        const vision = await runVisionObserver({
          imageBase64: payload.imageBase64,
          previousImageBase64: previousFrame?.thumbnailDataUrl.split(",")[1] ?? null,
          frameNumber,
          telemetry,
          context: clipContext,
        });

        await emitSystemLog(
          "VISION_OBSERVER",
          `${vision.sceneCaption} | Subjects: ${vision.objects.map((o) => `${o.label} [${o.activity}] ref=${o.trackRef}`).join(", ") || "none"}`,
          {
            hasActivity: vision.hasActivity,
            objectCount: vision.objects.length,
            comparedWithPreviousFrame: Boolean(previousFrame),
            durationMs: Date.now() - visionStartedAt,
          },
        );

        // ── Identity, part 1: stable in-clip tracks (deterministic) ──
        stage = "IDENTITY";
        const tracked = assignTracks({
          context: clipContext,
          observed: vision.objects,
          offsetSec: telemetry.offsetSec,
        });

        // ── Identity, part 2: link new tracks to today's memory (re-identification) ──
        const dayMemory = await loadDayMemory(db, telemetry.operationalDay);
        const linkedInThisPatrol = new Set(
          Object.values(clipContext.entityDwellMap)
            .map((t) => t.entityKey)
            .filter((k): k is string => Boolean(k)),
        );
        const identityNotes: Array<Record<string, unknown>> = [];
        const reidUpdates: Record<string, TrackReidState> = {};
        const objects: DetectedObject[] = [];

        const candidatesFor = (category: DetectedObject["category"]) =>
          category === "vehicle" || category === "person"
            ? loadReidCandidates({
                db,
                mem: dayMemory,
                category,
                excludeEntityKeys: [...linkedInThisPatrol],
              })
            : Promise.resolve([]);

        for (const obj of tracked.objects) {
          const track = clipContext.entityDwellMap[obj.trackId];

          // Known track. Retry re-ID while it is uncertain: later frames are usually better views.
          if (obj.entityKey) {
            const reid = track?.reid;
            if (!reid || reid.settled) {
              objects.push(obj);
              continue;
            }
            const candidates = await candidatesFor(obj.category);
            const decision = await matchAgainstDayMemory({
              subject: obj,
              currentFrameBase64: payload.imageBase64,
              candidates,
            });
            reidUpdates[obj.trackId] = nextReidState(reid, decision);
            let entityKey = obj.entityKey;
            if (decision.entityKey) {
              await mergeEntityInto(db, {
                fromKey: obj.entityKey,
                toKey: decision.entityKey,
                missionId: mission.id,
                operationalDay: telemetry.operationalDay,
              });
              linkedInThisPatrol.delete(obj.entityKey);
              linkedInThisPatrol.add(decision.entityKey);
              dayMemory.entities = dayMemory.entities.filter((e) => e.entityKey !== obj.entityKey);

              // A "possible repeat" raised on the poor first view is now confirmed: upgrade it in place.
              const confirmNote = ` Confirmed on a closer view: ${entityTag(obj.entityKey)} re-identified as ${entityTag(decision.entityKey)} (${decision.method}, confidence ${decision.confidence.toFixed(2)}).`;
              const upgraded = await db
                .update(alerts)
                .set({
                  title: sql`regexp_replace(${alerts.title}, '^possible repeat( vehicle)?[:,]?[[:space:]]*', 'Repeat vehicle confirmed: ', 'i')`,
                  reasoning: sql`${alerts.reasoning} || ${confirmNote}`,
                })
                .where(and(eq(alerts.missionId, mission.id), eq(alerts.ruleId, "RULE_REPEAT_VEHICLE_ENTRY")))
                .returning();
              for (const a of upgraded) controller.enqueue(formatSse("alert_raised", a));
              await db
                .update(curatedLogs)
                .set({ summary: sql`${curatedLogs.summary} || ${confirmNote}` })
                .where(and(eq(curatedLogs.missionId, mission.id), eq(curatedLogs.category, "VEHICLE")));
              entityKey = decision.entityKey;
            }
            objects.push({ ...obj, entityKey });
            identityNotes.push({
              trackId: obj.trackId,
              entityKey,
              tag: entityTag(entityKey),
              method: decision.method,
              confidence: decision.confidence,
              reasoning: decision.reasoning,
              candidates: candidates.map((c) => c.tag),
              retry: reid.attempts + 1,
              mergedFrom: decision.entityKey ? entityTag(obj.entityKey) : undefined,
            });
            continue;
          }

          // New track: first re-ID attempt against today's memory.
          const candidates = await candidatesFor(obj.category);
          const decision = await matchAgainstDayMemory({
            subject: obj,
            currentFrameBase64: payload.imageBase64,
            candidates,
          });
          reidUpdates[obj.trackId] = nextReidState(undefined, decision);

          let entityKey = decision.entityKey;
          if (!entityKey) {
            entityKey = mintEntityKey(
              obj.category,
              telemetry.operationalDay,
              nextEntityNumber(dayMemory.entities.map((e) => e.entityKey), obj.category, telemetry.operationalDay),
            );
            dayMemory.entities.push({
              entityKey,
              tag: entityTag(entityKey),
              category: obj.category,
              label: obj.label,
              sightingCount: 0,
              firstSeenAt: telemetry.simulatedTimestamp,
              lastSeenAt: telemetry.simulatedTimestamp,
              patrols: [],
            });
          }
          linkedInThisPatrol.add(entityKey);
          objects.push({ ...obj, entityKey });
          identityNotes.push({
            trackId: obj.trackId,
            entityKey,
            tag: entityTag(entityKey),
            method: decision.method,
            confidence: decision.confidence,
            reasoning: decision.reasoning,
            candidates: candidates.map((c) => c.tag),
            retry: 1,
          });
        }

        await emitSystemLog(
          "IDENTITY",
          objects.length === 0
            ? "No subjects to track"
            : objects
                .map((o) => {
                  const t = tracked.decisions.find((d) => d.trackId === o.trackId);
                  const note = identityNotes.find((n) => n.trackId === o.trackId);
                  const linked = note?.method === "VISUAL_REID" || note?.method === "PLATE_MATCH";
                  const link = !note
                    ? `= ${entityTag(o.entityKey)}`
                    : note.mergedFrom
                      ? `re-identified on retry ${note.retry}: ${note.mergedFrom} merged into ${entityTag(o.entityKey)} (${note.method}, ${Number(note.confidence).toFixed(2)})`
                      : Number(note.retry) > 1
                        ? `still ${entityTag(o.entityKey)}, retry ${note.retry} (${note.method}, ${Number(note.confidence).toFixed(2)})`
                        : `${linked ? "re-identified as" : "new identity"} ${entityTag(o.entityKey)} (${note.method}, ${Number(note.confidence).toFixed(2)})`;
                  return `${o.trackId} ${t?.how === "NEW_TRACK" ? "new track" : t?.how === "APPEARANCE_FALLBACK" ? "continued (appearance fallback)" : "continued"} → ${link}`;
                })
                .join(" · "),
          { trackDecisions: tracked.decisions, identity: identityNotes },
        );

        const nextContext = advanceClipContext({
          context: clipContext,
          frameNumber,
          offsetSec: telemetry.offsetSec,
          simulatedTimestamp: telemetry.simulatedTimestamp,
          sceneCaption: vision.sceneCaption,
          updatedNarrative: vision.updatedNarrative,
          objects,
          nextTrackNumber: tracked.nextTrackNumber,
        });
        for (const [trackId, reid] of Object.entries(reidUpdates)) {
          const t = nextContext.entityDwellMap[trackId];
          if (t) nextContext.entityDwellMap[trackId] = { ...t, reid };
        }

        const dwellNote = Object.values(nextContext.entityDwellMap)
          .map((e) => `${e.trackId}${e.entityKey ? `=${entityTag(e.entityKey)}` : ""} ${e.displayLabel} (${e.dwellSeconds}s dwell)`)
          .join(", ");

        await emitSystemLog(
          "CONTEXT",
          `Updated clip memory | Tracks: ${dwellNote || "none"}`,
          {
            narrative: nextContext.runningNarrative,
            entities: Object.values(nextContext.entityDwellMap).map((e) => ({
              trackId: e.trackId,
              entityKey: e.entityKey,
              displayLabel: e.displayLabel,
              dwellSeconds: e.dwellSeconds,
              sightingCount: e.sightingCount,
            })),
          },
        );
        controller.enqueue(formatSse("context_update", nextContext));

        const searchTokens = [
          telemetry.zone,
          telemetry.zoneName,
          telemetry.simulatedTimestamp,
          vision.sceneCaption,
          ...objects.flatMap((o) => [
            o.category,
            o.label,
            o.appearance,
            o.trackId,
            entityTag(o.entityKey),
            o.entityKey,
            o.activity,
            o.plateText ?? "",
            ...o.attributes,
          ]),
        ]
          .join(" ")
          .toLowerCase();

        stage = "DB_INDEX";
        const [savedFrame] = await db
          .insert(frameIndex)
          .values({
            missionId: payload.missionId,
            frameNumber,
            offsetSec: telemetry.offsetSec,
            simulatedTimestamp: telemetry.simulatedTimestamp,
            zone: telemetry.zone,
            sharpnessScore: payload.sharpnessScore,
            telemetry,
            sceneCaption: vision.sceneCaption,
            objects,
            searchText: searchTokens,
            thumbnailDataUrl: payload.thumbnailDataUrl,
          })
          .returning();

        await emitSystemLog(
          "DB_INDEX",
          `Indexed frame #${savedFrame.id} (${telemetry.zone} @ ${telemetry.simulatedTimestamp})`,
        );
        controller.enqueue(formatSse("frame_indexed", savedFrame));

        // Day memory: one row per identity per operational day.
        const uniqueByKey = new Map(objects.map((o) => [o.entityKey, o]));
        if (uniqueByKey.size > 0) {
          const existingRows = await db
            .select()
            .from(entitySightings)
            .where(
              and(
                inArray(entitySightings.entityKey, [...uniqueByKey.keys()]),
                eq(entitySightings.simulatedDate, telemetry.operationalDay),
              ),
            );
          const existingMap = new Map(existingRows.map((r) => [r.entityKey, r]));
          for (const [entityKey, obj] of uniqueByKey) {
            const existing = existingMap.get(entityKey);
            if (existing) {
              await db
                .update(entitySightings)
                .set({
                  missionIds: existing.missionIds.includes(mission.id)
                    ? existing.missionIds
                    : [...existing.missionIds, mission.id],
                  sightingCount: existing.sightingCount + 1,
                  lastSeenAt: telemetry.simulatedTimestamp,
                  zones: existing.zones.includes(telemetry.zone)
                    ? existing.zones
                    : [...existing.zones, telemetry.zone],
                })
                .where(eq(entitySightings.id, existing.id));
            } else {
              await db
                .insert(entitySightings)
                .values({
                  entityKey,
                  displayLabel: obj.label,
                  category: obj.category,
                  simulatedDate: telemetry.operationalDay,
                  missionIds: [mission.id],
                  sightingCount: 1,
                  firstSeenAt: telemetry.simulatedTimestamp,
                  lastSeenAt: telemetry.simulatedTimestamp,
                  zones: [telemetry.zone],
                })
                .onConflictDoNothing();
            }
          }
        }

        const hasTrackedEntities =
          Object.keys(nextContext.entityDwellMap).length > 0;

        if (vision.hasActivity || hasTrackedEntities) {
          stage = "POLICY_ANALYST";
          const [existingMissionAlerts, freshDayMemory] = await Promise.all([
            db
              .select({ ruleId: alerts.ruleId })
              .from(alerts)
              .where(eq(alerts.missionId, payload.missionId)),
            loadDayMemory(db, telemetry.operationalDay),
          ]);
          const alreadyAlertedKeys = existingMissionAlerts.map((a) => a.ruleId);
          const dayMemoryText = formatDayMemoryForPrompt(freshDayMemory, {
            currentMissionId: mission.id,
            entityKeysInFrame: [...uniqueByKey.keys()],
          });

          const policyStartedAt = Date.now();
          const policyResult = await runPolicyAnalyst({
            frameNumber,
            sceneCaption: vision.sceneCaption,
            objects,
            telemetry,
            context: nextContext,
            dayMemoryText,
            alreadyAlertedKeys,
          });

          await emitSystemLog(
            "POLICY_ANALYST",
            `Decision: ${policyResult.decision} — ${policyResult.reasoning}`,
            {
              skipped: false,
              decision: policyResult.decision,
              reasoning: policyResult.reasoning,
              proposedAlertRuleIds: policyResult.alertsToRaise.map((a) => a.ruleId),
              dayMemory: dayMemoryText,
              durationMs: Date.now() - policyStartedAt,
            },
          );

          for (const alertCandidate of policyResult.alertsToRaise) {
            if (alreadyAlertedKeys.includes(alertCandidate.ruleId)) {
              continue;
            }
            alreadyAlertedKeys.push(alertCandidate.ruleId);

            const [savedAlert] = await db
              .insert(alerts)
              .values({
                missionId: payload.missionId,
                frameId: savedFrame.id,
                ruleId: alertCandidate.ruleId,
                severity: alertCandidate.severity,
                title: alertCandidate.title,
                reasoning: alertCandidate.reasoning,
                recommendation: alertCandidate.recommendation,
                simulatedTimestamp: telemetry.simulatedTimestamp,
                zone: telemetry.zone,
              })
              .returning();

            controller.enqueue(formatSse("alert_raised", savedAlert));
          }

          if (policyResult.curatedEventHint) {
            const existingCurated = await db
              .select()
              .from(curatedLogs)
              .where(
                and(
                  eq(curatedLogs.missionId, payload.missionId),
                  eq(curatedLogs.category, policyResult.curatedEventHint.category),
                ),
              );

            if (existingCurated.length === 0) {
              const [savedCurated] = await db
                .insert(curatedLogs)
                .values({
                  missionId: payload.missionId,
                  simulatedTimestamp: telemetry.simulatedTimestamp,
                  zone: telemetry.zone,
                  category: policyResult.curatedEventHint.category,
                  summary: policyResult.curatedEventHint.summary,
                  linkedFrameId: savedFrame.id,
                })
                .returning();

              controller.enqueue(formatSse("curated_log", savedCurated));
            }
          }
        } else {
          await emitSystemLog(
            "POLICY_ANALYST",
            "Skipped Stage 2 — clear frame with no active entities",
            { skipped: true },
          );
        }

        await Promise.all([
          db
            .update(missions)
            .set({ contextSnapshot: nextContext })
            .where(eq(missions.id, payload.missionId)),
          pendingLogs.length > 0
            ? db.insert(systemLogs).values(pendingLogs)
            : Promise.resolve(),
        ]);

        controller.enqueue(
          formatSse("done", {
            frameId: savedFrame.id,
            context: nextContext,
          }),
        );
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Frame analysis failed";
        // Persist the partial trail plus the failure, so failed frames are visible after the fact.
        pendingLogs.push({
          missionId: payload.missionId,
          frameNumber: payload.frameNumber,
          stepType: stage,
          message: `FAILED at ${stage}: ${message}`,
          metadata: { failed: true, stage, error: message },
        });
        await db
          .insert(systemLogs)
          .values(pendingLogs)
          .catch(() => undefined);
        controller.enqueue(formatSse("error", { message, stage }));
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      ...guard.headers,
    },
  });
}
