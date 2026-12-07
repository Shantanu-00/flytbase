import {
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  ClipContextState,
  DetectedObject,
  FrameTelemetryPacket,
} from "@/lib/types";

export const missions = pgTable("missions", {
  id: uuid("id").defaultRandom().primaryKey(),
  clipId: text("clip_id").notNull(),
  title: text("title").notNull(),
  droneId: text("drone_id").notNull(),
  zone: text("zone").notNull(),
  startedAtSim: text("started_at_sim").notNull(),
  endedAtSim: text("ended_at_sim"),
  status: text("status").notNull().default("RUNNING"),
  oneSentenceSummary: text("one_sentence_summary"),
  contextSnapshot: jsonb("context_snapshot").$type<ClipContextState>(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const frameIndex = pgTable(
  "frame_index",
  {
    id: serial("id").primaryKey(),
    missionId: uuid("mission_id")
      .notNull()
      .references(() => missions.id, { onDelete: "cascade" }),
    frameNumber: integer("frame_number").notNull(),
    offsetSec: integer("offset_sec").notNull(),
    simulatedTimestamp: text("simulated_timestamp").notNull(),
    zone: text("zone").notNull(),
    sharpnessScore: doublePrecision("sharpness_score").notNull(),
    telemetry: jsonb("telemetry").$type<FrameTelemetryPacket>().notNull(),
    sceneCaption: text("scene_caption").notNull(),
    objects: jsonb("objects").$type<DetectedObject[]>().notNull(),
    searchText: text("search_text").notNull(),
    thumbnailDataUrl: text("thumbnail_data_url").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("frame_index_mission_idx").on(table.missionId),
    index("frame_index_zone_idx").on(table.zone),
    index("frame_index_sim_ts_idx").on(table.simulatedTimestamp),
  ],
);

export const entitySightings = pgTable(
  "entity_sightings",
  {
    id: serial("id").primaryKey(),
    entityKey: text("entity_key").notNull(),
    displayLabel: text("display_label").notNull(),
    category: text("category").notNull(),
    simulatedDate: text("simulated_date").notNull(),
    missionIds: jsonb("mission_ids").$type<string[]>().notNull(),
    sightingCount: integer("sighting_count").notNull().default(1),
    firstSeenAt: text("first_seen_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    zones: jsonb("zones").$type<string[]>().notNull(),
  },
  (table) => [
    uniqueIndex("entity_sightings_key_date_uidx").on(
      table.entityKey,
      table.simulatedDate,
    ),
  ],
);

export const alerts = pgTable(
  "alerts",
  {
    id: serial("id").primaryKey(),
    missionId: uuid("mission_id")
      .notNull()
      .references(() => missions.id, { onDelete: "cascade" }),
    frameId: integer("frame_id").references(() => frameIndex.id, {
      onDelete: "set null",
    }),
    ruleId: text("rule_id").notNull(),
    severity: text("severity").notNull(),
    title: text("title").notNull(),
    reasoning: text("reasoning").notNull(),
    recommendation: text("recommendation").notNull(),
    simulatedTimestamp: text("simulated_timestamp").notNull(),
    zone: text("zone").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("alerts_mission_idx").on(table.missionId)],
);

export const curatedLogs = pgTable(
  "curated_logs",
  {
    id: serial("id").primaryKey(),
    missionId: uuid("mission_id")
      .notNull()
      .references(() => missions.id, { onDelete: "cascade" }),
    simulatedTimestamp: text("simulated_timestamp").notNull(),
    zone: text("zone").notNull(),
    category: text("category").notNull(),
    summary: text("summary").notNull(),
    linkedFrameId: integer("linked_frame_id").references(() => frameIndex.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("curated_logs_mission_idx").on(table.missionId)],
);

export const systemLogs = pgTable(
  "system_logs",
  {
    id: serial("id").primaryKey(),
    missionId: uuid("mission_id")
      .notNull()
      .references(() => missions.id, { onDelete: "cascade" }),
    frameNumber: integer("frame_number"),
    stepType: text("step_type").notNull(),
    message: text("message").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("system_logs_mission_idx").on(table.missionId)],
);

export const rateLimits = pgTable("rate_limits", {
  bucketKey: text("bucket_key").primaryKey(),
  count: integer("count").notNull().default(1),
  windowEndsAt: timestamp("window_ends_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
