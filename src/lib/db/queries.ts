import { and, asc, desc, eq, gte, ilike, lte, or } from "drizzle-orm";
import { getDb } from "./index";
import {
  alerts,
  curatedLogs,
  entitySightings,
  frameIndex,
  missions,
  systemLogs,
} from "./schema";

export interface FrameQueryFilters {
  q?: string;
  objectCategory?: string;
  zone?: string;
  from?: string;
  to?: string;
  missionId?: string;
  limit?: number;
}

export async function queryFrames(filters: FrameQueryFilters) {
  const db = getDb();
  const conditions = [];

  if (filters.missionId) {
    conditions.push(eq(frameIndex.missionId, filters.missionId));
  }
  if (filters.zone && filters.zone !== "ALL") {
    conditions.push(eq(frameIndex.zone, filters.zone));
  }
  if (filters.from) {
    conditions.push(gte(frameIndex.simulatedTimestamp, filters.from));
  }
  if (filters.to) {
    conditions.push(lte(frameIndex.simulatedTimestamp, filters.to));
  }
  if (filters.q?.trim()) {
    const tokens = filters.q
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0 && !["show", "all", "events", "of", "today", "the", "in", "at"].includes(t));

    for (const token of tokens) {
      conditions.push(ilike(frameIndex.searchText, `%${token}%`));
    }
  }
  if (filters.objectCategory?.trim()) {
    conditions.push(
      ilike(frameIndex.searchText, `%${filters.objectCategory.trim().toLowerCase()}%`),
    );
  }

  return db
    .select()
    .from(frameIndex)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(frameIndex.simulatedTimestamp), asc(frameIndex.frameNumber))
    .limit(filters.limit ?? 60);
}

export async function queryEntitySightings(entityQuery?: string) {
  const db = getDb();
  if (!entityQuery?.trim()) {
    return db.select().from(entitySightings);
  }
  const needle = `%${entityQuery.trim().toLowerCase()}%`;
  return db
    .select()
    .from(entitySightings)
    .where(
      or(
        ilike(entitySightings.entityKey, needle),
        ilike(entitySightings.displayLabel, needle),
        ilike(entitySightings.category, needle),
      ),
    );
}

export async function queryAlerts(params?: {
  severity?: string;
  missionId?: string;
}) {
  const db = getDb();
  const conditions = [];
  if (params?.severity) {
    conditions.push(eq(alerts.severity, params.severity));
  }
  if (params?.missionId) {
    conditions.push(eq(alerts.missionId, params.missionId));
  }

  return db
    .select()
    .from(alerts)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(alerts.id));
}

export async function queryMissionsAndLogs(missionId?: string) {
  const db = getDb();
  const [missionRows, curatedRows, sysRows] = await Promise.all([
    missionId
      ? db.select().from(missions).where(eq(missions.id, missionId))
      : db.select().from(missions).orderBy(asc(missions.startedAtSim)),
    missionId
      ? db
          .select()
          .from(curatedLogs)
          .where(eq(curatedLogs.missionId, missionId))
          .orderBy(asc(curatedLogs.simulatedTimestamp))
      : db
          .select()
          .from(curatedLogs)
          .orderBy(asc(curatedLogs.simulatedTimestamp)),
    missionId
      ? db
          .select()
          .from(systemLogs)
          .where(eq(systemLogs.missionId, missionId))
          .orderBy(asc(systemLogs.id))
      : db.select().from(systemLogs).orderBy(asc(systemLogs.id)).limit(200),
  ]);

  return {
    missions: missionRows,
    curatedLogs: curatedRows,
    systemLogs: sysRows,
  };
}
