import type { ZoneId } from "@/lib/site/site-plan";

/** A patrol zone on the site plan (see src/lib/site/site-plan.ts). */
export type PropertyZone = ZoneId;

export type ObjectCategory =
  | "vehicle"
  | "person"
  | "animal"
  | "package"
  | "other";

export type AlertSeverity = "INFO" | "MEDIUM" | "HIGH" | "CRITICAL";

export type CuratedCategory =
  | "VEHICLE"
  | "LOITERING"
  | "INTRUSION"
  | "HAZARD"
  | "NORMAL";

export type SystemStepType =
  | "FRAME_SELECTOR"
  | "TELEMETRY"
  | "CONTEXT"
  | "VISION_OBSERVER"
  | "IDENTITY"
  | "POLICY_ANALYST"
  | "SUMMARIZER"
  | "DB_INDEX";

/**
 * A scenario: everything needed to replay one drone clip. Deliberately minimal so anyone can
 * author one — the drone's position and altitude are derived from the zone on the site plan.
 */
export interface ScenarioManifest {
  clipId: string;
  title: string;
  /** Video URL (e.g. /clips/ford-lunch.mp4). Omitted for uploads, which provide a blob URL. */
  video?: string;
  zone: ZoneId;
  /** Local start time with offset, e.g. 2026-12-07T12:15:00+05:30. */
  startTime: string;
  droneId?: string;
}

/** Telemetry for one analysed frame, resolved from the scenario + the frame's offset. */
export interface FrameTelemetryPacket {
  clipId: string;
  droneId: string;
  offsetSec: number;
  zone: ZoneId;
  zoneName: string;
  lat: number;
  lng: number;
  altitudeM: number;
  simulatedTimestamp: string;
  simulatedHour: number;
  simulatedDate: string;
  /** Security "day" (06:00 → 06:00 local). Day memory is scoped to this. */
  operationalDay: string;
}

export interface DetectedObject {
  category: ObjectCategory;
  /** What it is, never what it is doing — e.g. "Blue Ford F-150 pickup". */
  label: string;
  /** Stable visual description used for identity: colour, make/model, clothing, build. */
  appearance: string;
  /** Licence plate text, only when fully legible. */
  plateText: string | null;
  attributes: string[];
  confidence: number;
  activity: string;
  /** In-clip track id (T1, T2…) — same subject across frames of this clip. Assigned by code. */
  trackId: string;
  /** Day-memory identity (e.g. veh-20261207-1) — same subject across clips today. */
  entityKey: string;
}

export interface TrackedClipEntity {
  trackId: string;
  /** Day-memory identity this track resolved to; null until identity resolution runs. */
  entityKey: string | null;
  displayLabel: string;
  appearance: string;
  plateText: string | null;
  category: ObjectCategory;
  firstSeenSec: number;
  lastSeenSec: number;
  dwellSeconds: number;
  sightingCount: number;
  actions: string[];
  /**
   * Cross-patrol re-identification state. An uncertain track (a near-miss against an earlier
   * identity) is retried on its next frames, because the first view is usually the worst one.
   */
  reid?: TrackReidState;
}

export interface TrackReidState {
  attempts: number;
  /** No more retries: linked, nothing to compare with, or out of attempts. */
  settled: boolean;
  /** Best earlier identity that did not clear the confidence bar. */
  possibleMatch: { entityKey: string; confidence: number; reasoning: string } | null;
}

export interface RecentFrameSummary {
  frameNumber: number;
  offsetSec: number;
  simulatedTimestamp: string;
  sceneCaption: string;
  objectLabels: string[];
}

/** Per-clip working memory. Owned by the server (missions.context_snapshot). */
export interface ClipContextState {
  runningNarrative: string;
  /** Keyed by trackId. */
  entityDwellMap: Record<string, TrackedClipEntity>;
  recentFrames: RecentFrameSummary[];
  nextTrackNumber: number;
}

export interface PolicyEvaluationAlert {
  ruleId: string;
  severity: AlertSeverity;
  title: string;
  reasoning: string;
  recommendation: string;
}
