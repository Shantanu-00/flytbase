import type { BucketOutcome, CandidatePreview } from "@/lib/video/frame-selector";
import type {
  AlertSeverity,
  ClipContextState,
  CuratedCategory,
  DetectedObject,
  FrameTelemetryPacket,
  SystemStepType,
} from "@/lib/types";

export interface MissionDTO {
  id: string;
  clipId: string;
  title: string;
  droneId: string;
  zone: string;
  startedAtSim: string;
  endedAtSim: string | null;
  status: string;
  oneSentenceSummary: string | null;
  contextSnapshot: ClipContextState | null;
  createdAt: string;
}

export interface FrameDTO {
  id: number;
  missionId: string;
  frameNumber: number;
  offsetSec: number;
  simulatedTimestamp: string;
  zone: string;
  sharpnessScore: number;
  telemetry: FrameTelemetryPacket;
  sceneCaption: string;
  objects: DetectedObject[];
  searchText: string;
  thumbnailDataUrl: string;
}

export interface AlertDTO {
  id: number;
  missionId: string;
  frameId: number | null;
  ruleId: string;
  severity: AlertSeverity;
  title: string;
  reasoning: string;
  recommendation: string;
  simulatedTimestamp: string;
  zone: string;
}

export interface CuratedLogDTO {
  id: number;
  missionId: string;
  simulatedTimestamp: string;
  zone: string;
  category: CuratedCategory;
  summary: string;
  linkedFrameId: number | null;
}

export interface SystemLogDTO {
  id?: number;
  missionId: string;
  frameNumber: number | null;
  stepType: SystemStepType;
  message: string;
  metadata?: Record<string, unknown> | null;
  createdAt?: string;
}

export interface EntitySightingDTO {
  id: number;
  entityKey: string;
  displayLabel: string;
  category: string;
  simulatedDate: string;
  missionIds: string[];
  sightingCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  zones: string[];
}

/** GET /api/frames/[id] — one frame plus every pipeline step recorded for it. */
export interface FrameAnalysisDTO {
  frame: FrameDTO;
  mission: { id: string; clipId: string; title: string } | null;
  steps: SystemLogDTO[];
  alerts: AlertDTO[];
  curatedLogs: CuratedLogDTO[];
}

/** Lifecycle of one second of video, from candidate sampling to VLM analysis. */
export type FrameAnalysisStatus =
  | "SAMPLING"
  | "QUEUED"
  | "ANALYZING"
  | "ANALYZED"
  | "FAILED"
  | "NOT_ANALYZED";

export interface SelectionBucketView {
  offsetSec: number;
  candidates: CandidatePreview[];
  bestIndex: number | null;
  /** null while candidates are still being sampled. */
  outcome: BucketOutcome | null;
  sceneDelta: number;
  reason: string;
  frameNumber: number | null;
  status: FrameAnalysisStatus;
  frameId: number | null;
  error?: string;
}

/** Client-side record of one clip's frame selection (candidate thumbnails are not persisted). */
export interface SelectionRun {
  runKey: string;
  clipId: string;
  label: string;
  missionId: string | null;
  buckets: SelectionBucketView[];
}

export type InspectTarget =
  | { kind: "frame"; frameId: number }
  | {
      kind: "candidate";
      runKey: string;
      offsetSec: number;
      candidateIndex: number;
    };
