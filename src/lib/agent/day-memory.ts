import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { getDb } from "@/lib/db";
import { alerts, entitySightings, frameIndex, missions } from "@/lib/db/schema";
import { getZone, isZoneId } from "@/lib/site/site-plan";
import { formatShortSimTime, operationalDay } from "@/lib/video/telemetry";
import type { DetectedObject, ObjectCategory } from "@/lib/types";
import { entityTag, type DayEntityCandidate } from "./identity";

type Db = ReturnType<typeof getDb>;

/**
 * Everything the agent remembers about one operational day (06:00 → 06:00), across every patrol —
 * built-in demos and uploads alike. Rebuilt from Postgres on every frame, so it survives reloads,
 * server restarts and serverless cold starts, and is cleared only by Reset. A new operational day
 * starts with an empty memory automatically.
 */
export interface DayMemory {
  operationalDay: string;
  patrols: Array<{
    missionId: string;
    title: string;
    zone: string;
    startedAtSim: string;
    status: string;
    summary: string | null;
  }>;
  entities: Array<{
    entityKey: string;
    tag: string;
    category: ObjectCategory;
    label: string;
    sightingCount: number;
    firstSeenAt: string;
    lastSeenAt: string;
    patrols: Array<{ missionId: string; startedAtSim: string; zone: string }>;
  }>;
  alerts: Array<{
    missionId: string;
    severity: string;
    ruleId: string;
    title: string;
    simulatedTimestamp: string;
    zone: string;
  }>;
}

export async function loadDayMemory(db: Db, opDay: string): Promise<DayMemory> {
  const allMissions = await db
    .select({
      id: missions.id,
      title: missions.title,
      zone: missions.zone,
      startedAtSim: missions.startedAtSim,
      status: missions.status,
      summary: missions.oneSentenceSummary,
    })
    .from(missions)
    .orderBy(asc(missions.startedAtSim));
  const dayMissions = allMissions.filter((m) => operationalDay(m.startedAtSim) === opDay);
  const ids = dayMissions.map((m) => m.id);

  const [entityRows, alertRows] = await Promise.all([
    db.select().from(entitySightings).where(eq(entitySightings.simulatedDate, opDay)),
    ids.length > 0
      ? db.select().from(alerts).where(inArray(alerts.missionId, ids)).orderBy(asc(alerts.simulatedTimestamp))
      : Promise.resolve([]),
  ]);

  const byId = new Map(dayMissions.map((m) => [m.id, m]));
  return {
    operationalDay: opDay,
    patrols: dayMissions.map((m) => ({
      missionId: m.id,
      title: m.title,
      zone: m.zone,
      startedAtSim: m.startedAtSim,
      status: m.status,
      summary: m.summary,
    })),
    entities: entityRows
      // Only resolved identities ("veh-20261207-1"); rows from the old label-based scheme are ignored.
      .filter((e) => /^[a-z]+-\d{8}-\d+$/.test(e.entityKey))
      .map((e) => ({
        entityKey: e.entityKey,
        tag: entityTag(e.entityKey),
        category: e.category as ObjectCategory,
        label: e.displayLabel,
        sightingCount: e.sightingCount,
        firstSeenAt: e.firstSeenAt,
        lastSeenAt: e.lastSeenAt,
        patrols: e.missionIds
          .map((id) => byId.get(id))
          .filter((m): m is NonNullable<typeof m> => Boolean(m))
          .map((m) => ({ missionId: m.id, startedAtSim: m.startedAtSim, zone: m.zone })),
      }))
      .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt)),
    alerts: alertRows.map((a) => ({
      missionId: a.missionId,
      severity: a.severity,
      ruleId: a.ruleId,
      title: a.title,
      simulatedTimestamp: a.simulatedTimestamp,
      zone: a.zone,
    })),
  };
}

function zoneLabel(zone: string): string {
  return isZoneId(zone) ? getZone(zone).name : zone;
}

/** The day memory as Stage 2 (the decision-maker) reads it. */
export function formatDayMemoryForPrompt(
  mem: DayMemory,
  opts: { currentMissionId: string; entityKeysInFrame: string[] },
): string {
  const lines: string[] = [];
  lines.push(`Operational day ${mem.operationalDay} (06:00 → 06:00). All patrols today, oldest first:`);
  if (mem.patrols.length === 0) lines.push("- (none)");
  for (const p of mem.patrols) {
    const current = p.missionId === opts.currentMissionId;
    lines.push(
      `- ${formatShortSimTime(p.startedAtSim)} ${zoneLabel(p.zone)} — "${p.title}"${current ? " ← CURRENT PATROL" : ""}${p.summary && !current ? `: ${p.summary}` : ""}`,
    );
  }
  lines.push("", "Known subjects today (identity resolved across patrols):");
  if (mem.entities.length === 0) lines.push("- (none yet)");
  for (const e of mem.entities) {
    const visits = e.patrols
      .map((p) => `${formatShortSimTime(p.startedAtSim)} ${zoneLabel(p.zone)}${p.missionId === opts.currentMissionId ? " (current)" : ""}`)
      .join(", ");
    const inFrame = opts.entityKeysInFrame.includes(e.entityKey);
    lines.push(
      `- ${e.tag} [${e.entityKey}] ${e.category} "${e.label}" — seen in ${e.patrols.length} patrol(s) today: ${visits || "—"}; ${e.sightingCount} frames${inFrame ? " ← IN THIS FRAME" : ""}`,
    );
  }
  lines.push("", "Alerts raised today:");
  if (mem.alerts.length === 0) lines.push("- (none)");
  for (const a of mem.alerts) {
    lines.push(`- [${a.severity}] ${formatShortSimTime(a.simulatedTimestamp)} ${zoneLabel(a.zone)} ${a.ruleId}: ${a.title}`);
  }
  return lines.join("\n");
}

/**
 * Today's known entities of one category, each with its best earlier frame, for re-identification.
 * Entities already linked to another track in the current patrol are excluded (one subject, one track).
 */
export async function loadReidCandidates(params: {
  db: Db;
  mem: DayMemory;
  category: ObjectCategory;
  excludeEntityKeys: string[];
}): Promise<DayEntityCandidate[]> {
  const { db, mem, category, excludeEntityKeys } = params;
  const pool = mem.entities.filter(
    (e) => e.category === category && !excludeEntityKeys.includes(e.entityKey),
  );

  return Promise.all(
    pool.map(async (e) => {
      const rows = await db
        .select({ id: frameIndex.id, objects: frameIndex.objects, thumbnailDataUrl: frameIndex.thumbnailDataUrl })
        .from(frameIndex)
        .where(sql`${frameIndex.objects} @> ${JSON.stringify([{ entityKey: e.entityKey }])}::jsonb`)
        .orderBy(desc(frameIndex.id))
        .limit(6);
      const scored = rows
        .map((r) => ({ r, o: r.objects.find((o: DetectedObject) => o.entityKey === e.entityKey) }))
        .filter((x): x is { r: (typeof rows)[number]; o: DetectedObject } => Boolean(x.o))
        .sort((a, b) => b.o.confidence - a.o.confidence);
      const best = scored[0];
      const plate = scored.find((x) => x.o.plateText)?.o.plateText ?? null;
      return {
        entityKey: e.entityKey,
        tag: e.tag,
        category: e.category,
        label: e.label,
        appearance: best?.o.appearance ?? e.label,
        plateText: plate,
        seenSummary: `seen ${e.patrols.map((p) => `${formatShortSimTime(p.startedAtSim)} at ${zoneLabel(p.zone)}`).join(", ")}`,
        thumbnailDataUrl: best?.r.thumbnailDataUrl ?? null,
      };
    }),
  );
}

/**
 * A track that was given a new identity on a poor first view and later re-identified as an
 * earlier one: rewrite this patrol's frames to the earlier identity and fold the sighting row in.
 */
export async function mergeEntityInto(
  db: Db,
  params: { fromKey: string; toKey: string; missionId: string; operationalDay: string },
): Promise<void> {
  const { fromKey, toKey, missionId, operationalDay: opDay } = params;
  if (fromKey === toKey) return;
  const from = JSON.stringify(fromKey);
  const to = JSON.stringify(toKey);
  await db
    .update(frameIndex)
    .set({
      objects: sql`replace(${frameIndex.objects}::text, ${from}, ${to})::jsonb`,
      searchText: sql`replace(${frameIndex.searchText}, ${fromKey}, ${toKey})`,
    })
    .where(eq(frameIndex.missionId, missionId));

  const rows = await db
    .select()
    .from(entitySightings)
    .where(and(eq(entitySightings.simulatedDate, opDay), inArray(entitySightings.entityKey, [fromKey, toKey])));
  const src = rows.find((r) => r.entityKey === fromKey);
  const dst = rows.find((r) => r.entityKey === toKey);
  if (!src || !dst) return;
  await db
    .update(entitySightings)
    .set({
      missionIds: [...new Set([...dst.missionIds, ...src.missionIds])],
      zones: [...new Set([...dst.zones, ...src.zones])],
      sightingCount: dst.sightingCount + src.sightingCount,
      firstSeenAt: src.firstSeenAt < dst.firstSeenAt ? src.firstSeenAt : dst.firstSeenAt,
      lastSeenAt: src.lastSeenAt > dst.lastSeenAt ? src.lastSeenAt : dst.lastSeenAt,
    })
    .where(eq(entitySightings.id, dst.id));
  await db.delete(entitySightings).where(eq(entitySightings.id, src.id));
}
