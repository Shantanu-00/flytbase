export interface SharpnessCandidate {
  offsetSecExact: number;
  gray: Uint8Array;
  sharpnessScore: number;
  thumbnailDataUrl: string;
  imageBase64: string;
}

export interface SelectedFrame {
  frameNumber: number;
  offsetSec: number;
  sharpnessScore: number;
  sceneDelta: number;
  thumbnailDataUrl: string;
  imageBase64: string;
  candidatesEvaluated: number;
  /** Sharpness of every candidate in this second (winner included), for the analysis trail. */
  candidateScores?: number[];
  winnerOffsetExact?: number;
}

/** One sampled candidate inside a 1-second bucket, as shown in the UI (no raw pixels). */
export interface CandidatePreview {
  candidateIndex: number;
  offsetSecExact: number;
  sharpnessScore: number;
  thumbnailDataUrl: string;
}

export type BucketOutcome =
  | "SELECTED"
  | "DROPPED_BLUR"
  | "SKIPPED_STATIC"
  | "NO_CANDIDATES";

/** The selector's full decision for one second of video. */
export interface SelectionBucket {
  offsetSec: number;
  candidates: CandidatePreview[];
  /** Sharpest candidate in the bucket (even when the bucket was rejected). */
  bestIndex: number | null;
  outcome: BucketOutcome;
  sceneDelta: number;
  reason: string;
  /** Sequential frame number sent for analysis, when outcome is SELECTED. */
  frameNumber: number | null;
}

export interface FrameSelectorLog {
  offsetSec: number;
  accepted: boolean;
  reason: string;
  sharpnessScore: number;
  sceneDelta: number;
}

export const ANALYSIS_GRAY_WIDTH = 160;
export const ANALYSIS_GRAY_HEIGHT = 90;
export const THUMBNAIL_WIDTH = 480;
export const THUMBNAIL_HEIGHT = 270;
export const DEFAULT_MIN_SHARPNESS_FLOOR = 6.0;
export const DEFAULT_MIN_SCENE_DELTA = 1.8;
export const DEFAULT_EMPTY_HEARTBEAT_SEC = 2;
/** Candidate sample points inside each 1-second bucket (sharpest one wins). */
export const CANDIDATE_OFFSETS = [0.0, 0.33, 0.66] as const;

/**
 * Computes spatial edge-gradient energy on a grayscale image buffer.
 * Sharp frames produce high edge scores; motion-blurred frames produce low scores.
 */
export function computeEdgeSharpness(
  gray: Uint8Array,
  width: number,
  height: number,
): number {
  if (width < 2 || height < 2 || gray.length < width * height) {
    return 0;
  }

  let totalGradient = 0;
  let samples = 0;

  for (let y = 0; y < height - 1; y++) {
    const rowOffset = y * width;
    const nextRowOffset = (y + 1) * width;
    for (let x = 0; x < width - 1; x++) {
      const idx = rowOffset + x;
      const dx = Math.abs(gray[idx + 1] - gray[idx]);
      const dy = Math.abs(gray[nextRowOffset + x] - gray[idx]);
      totalGradient += dx + dy;
      samples++;
    }
  }

  return samples === 0 ? 0 : Number((totalGradient / samples).toFixed(2));
}

/**
 * Computes mean absolute luminance difference (0 to 255) between two grayscale buffers.
 */
export function computeMeanDelta(
  prevGray: Uint8Array | null,
  currGray: Uint8Array,
): number {
  if (!prevGray || prevGray.length !== currGray.length || currGray.length === 0) {
    return 255;
  }

  let diffSum = 0;
  for (let i = 0; i < currGray.length; i++) {
    diffSum += Math.abs(currGray[i] - prevGray[i]);
  }
  return Number((diffSum / currGray.length).toFixed(2));
}

/**
 * Picks the sharpest candidate in a 1-second window and checks blur floor and scene delta.
 */
export function selectBestCandidateForSecond(params: {
  offsetSec: number;
  candidates: SharpnessCandidate[];
  lastAcceptedGray: Uint8Array | null;
  secondsSinceLastAccepted: number;
  hasActiveTrackedEntity: boolean;
  minSharpnessFloor?: number;
  minSceneDelta?: number;
  emptyHeartbeatSec?: number;
}): {
  selected: SharpnessCandidate | null;
  sceneDelta: number;
  log: FrameSelectorLog;
} {
  const {
    offsetSec,
    candidates,
    lastAcceptedGray,
    secondsSinceLastAccepted,
    hasActiveTrackedEntity,
    minSharpnessFloor = DEFAULT_MIN_SHARPNESS_FLOOR,
    minSceneDelta = DEFAULT_MIN_SCENE_DELTA,
    emptyHeartbeatSec = DEFAULT_EMPTY_HEARTBEAT_SEC,
  } = params;

  if (candidates.length === 0) {
    return {
      selected: null,
      sceneDelta: 0,
      log: {
        offsetSec,
        accepted: false,
        sharpnessScore: 0,
        sceneDelta: 0,
        reason: `No candidate frames extracted at t=${offsetSec}s`,
      },
    };
  }

  const best = candidates.reduce((top, cur) =>
    cur.sharpnessScore > top.sharpnessScore ? cur : top,
  );

  if (best.sharpnessScore < minSharpnessFloor) {
    return {
      selected: null,
      sceneDelta: 0,
      log: {
        offsetSec,
        accepted: false,
        sharpnessScore: best.sharpnessScore,
        sceneDelta: 0,
        reason: `Dropped blurred window at t=${offsetSec}s (best sharpness ${best.sharpnessScore} < floor ${minSharpnessFloor})`,
      },
    };
  }

  const sceneDelta = computeMeanDelta(lastAcceptedGray, best.gray);
  const heartbeatDue = secondsSinceLastAccepted >= emptyHeartbeatSec;

  if (
    lastAcceptedGray &&
    !hasActiveTrackedEntity &&
    !heartbeatDue &&
    sceneDelta < minSceneDelta
  ) {
    return {
      selected: null,
      sceneDelta,
      log: {
        offsetSec,
        accepted: false,
        sharpnessScore: best.sharpnessScore,
        sceneDelta,
        reason: `Skipped static background frame at t=${offsetSec}s (delta=${sceneDelta})`,
      },
    };
  }

  return {
    selected: best,
    sceneDelta,
    log: {
      offsetSec,
      accepted: true,
      sharpnessScore: best.sharpnessScore,
      sceneDelta,
      reason: `Selected sharpest of ${candidates.length} candidates at t=${offsetSec}s (sharpness=${best.sharpnessScore}, delta=${sceneDelta})`,
    },
  };
}

function rgbaToGrayscale(data: Uint8ClampedArray, pixelCount: number): Uint8Array {
  const gray = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const base = i * 4;
    gray[i] = Math.round(
      0.299 * data[base] + 0.587 * data[base + 1] + 0.114 * data[base + 2],
    );
  }
  return gray;
}

async function waitForVideoReady(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= 2 && Number.isFinite(video.duration)) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("Timed out loading video frames."));
    }, 15000);

    const onReady = () => {
      if (video.readyState >= 2) {
        cleanup();
        resolve();
      }
    };
    const onError = () => {
      cleanup();
      reject(new Error("Browser could not decode video file."));
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener("loadeddata", onReady);
      video.removeEventListener("canplay", onReady);
      video.removeEventListener("error", onError);
    };

    video.addEventListener("loadeddata", onReady);
    video.addEventListener("canplay", onReady);
    video.addEventListener("error", onError);
    video.load();
  });
}

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  const duration = Number.isFinite(video.duration) ? video.duration : 8;
  const clamped = Math.max(0, Math.min(timeSec, Math.max(0, duration - 0.05)));

  if (Math.abs(video.currentTime - clamped) < 0.01 && video.readyState >= 2) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      cleanup();
      resolve();
    }, 2000);

    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onSeeked);
    };

    video.addEventListener("seeked", onSeeked, { once: true });
    video.addEventListener("error", onSeeked, { once: true });
    video.currentTime = clamped;
  });
}

/**
 * Pre-buffers remote/public clip URLs into an in-memory Blob URL so browser
 * seeking runs from RAM in milliseconds without HTTP range-request stalls.
 */
async function resolvePlayableBlobUrl(videoUrl: string): Promise<{
  playableUrl: string;
  shouldRevoke: boolean;
}> {
  if (videoUrl.startsWith("blob:") || videoUrl.startsWith("data:")) {
    return { playableUrl: videoUrl, shouldRevoke: false };
  }
  const res = await fetch(videoUrl, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) {
    throw new Error(`Could not fetch video clip (${res.status}).`);
  }
  const blob = await res.blob();
  return { playableUrl: URL.createObjectURL(blob), shouldRevoke: true };
}

/**
 * Extracts sharp 1 FPS keyframes from a video clip using HTML5 Canvas.
 */
export async function extractSharpKeyframesFromVideo(
  videoUrl: string,
  options?: {
    maxSeconds?: number;
    minSharpnessFloor?: number;
    /**
     * Extraction runs before the VLM sees anything, so it cannot know whether an entity is
     * being tracked. Keeping every sharp second (the default) guarantees exact dwell times for
     * short demo clips; set false to drop near-identical static seconds (2s heartbeat ceiling).
     */
    retainStaticFrames?: boolean;
    onProgress?: (currentSec: number, totalSec: number) => void;
    /** Fires as each candidate is sampled, so the UI can show selection happening live. */
    onCandidate?: (offsetSec: number, candidate: CandidatePreview) => void;
    /** Fires once a second's candidates have been scored and a decision made. */
    onBucket?: (bucket: SelectionBucket) => void;
  },
): Promise<{
  durationSec: number;
  frames: SelectedFrame[];
  logs: FrameSelectorLog[];
  buckets: SelectionBucket[];
}> {
  const { playableUrl, shouldRevoke } = await resolvePlayableBlobUrl(videoUrl);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = playableUrl;

  try {
    await waitForVideoReady(video);

    const rawDuration = Number.isFinite(video.duration) ? video.duration : 8;
    const maxSec = Math.min(
      Math.max(1, Math.floor(rawDuration)),
      options?.maxSeconds ?? 25,
    );

    const grayCanvas = document.createElement("canvas");
    grayCanvas.width = ANALYSIS_GRAY_WIDTH;
    grayCanvas.height = ANALYSIS_GRAY_HEIGHT;
    const grayCtx = grayCanvas.getContext("2d", { willReadFrequently: true });

    const thumbCanvas = document.createElement("canvas");
    thumbCanvas.width = THUMBNAIL_WIDTH;
    thumbCanvas.height = THUMBNAIL_HEIGHT;
    const thumbCtx = thumbCanvas.getContext("2d");

    if (!grayCtx || !thumbCtx) {
      throw new Error("Canvas 2D context unavailable in browser.");
    }

    const frames: SelectedFrame[] = [];
    const logs: FrameSelectorLog[] = [];
    const buckets: SelectionBucket[] = [];
    let lastAcceptedGray: Uint8Array | null = null;
    let lastAcceptedOffset = -10;
    let frameCounter = 0;

    for (let sec = 0; sec < maxSec; sec++) {
      options?.onProgress?.(sec + 1, maxSec);
      const offsets = CANDIDATE_OFFSETS.map((o) => sec + o).filter(
        (t) => t < rawDuration - 0.05,
      );
      const candidates: SharpnessCandidate[] = [];

      for (const exactTime of offsets) {
        await seekVideo(video, exactTime);
        grayCtx.drawImage(video, 0, 0, ANALYSIS_GRAY_WIDTH, ANALYSIS_GRAY_HEIGHT);
        const imageData = grayCtx.getImageData(
          0,
          0,
          ANALYSIS_GRAY_WIDTH,
          ANALYSIS_GRAY_HEIGHT,
        );
        const gray = rgbaToGrayscale(
          imageData.data,
          ANALYSIS_GRAY_WIDTH * ANALYSIS_GRAY_HEIGHT,
        );
        const sharpnessScore = computeEdgeSharpness(
          gray,
          ANALYSIS_GRAY_WIDTH,
          ANALYSIS_GRAY_HEIGHT,
        );

        thumbCtx.drawImage(video, 0, 0, THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);
        const thumbnailDataUrl = thumbCanvas.toDataURL("image/jpeg", 0.75);
        const imageBase64 = thumbnailDataUrl.split(",")[1] ?? "";

        candidates.push({
          offsetSecExact: exactTime,
          gray,
          sharpnessScore,
          thumbnailDataUrl,
          imageBase64,
        });
        options?.onCandidate?.(sec, {
          candidateIndex: candidates.length - 1,
          offsetSecExact: Number(exactTime.toFixed(2)),
          sharpnessScore,
          thumbnailDataUrl,
        });
      }

      const { selected, sceneDelta, log } = selectBestCandidateForSecond({
        offsetSec: sec,
        candidates,
        lastAcceptedGray,
        secondsSinceLastAccepted: sec - lastAcceptedOffset,
        hasActiveTrackedEntity: options?.retainStaticFrames ?? true,
        minSharpnessFloor: options?.minSharpnessFloor ?? DEFAULT_MIN_SHARPNESS_FLOOR,
      });

      logs.push(log);

      const bestIndex =
        candidates.length === 0
          ? null
          : candidates.reduce(
              (bi, c, i) =>
                c.sharpnessScore > candidates[bi].sharpnessScore ? i : bi,
              0,
            );
      const outcome: BucketOutcome = selected
        ? "SELECTED"
        : candidates.length === 0
          ? "NO_CANDIDATES"
          : log.reason.startsWith("Dropped blurred")
            ? "DROPPED_BLUR"
            : "SKIPPED_STATIC";
      const bucket: SelectionBucket = {
        offsetSec: sec,
        candidates: candidates.map((c, i) => ({
          candidateIndex: i,
          offsetSecExact: Number(c.offsetSecExact.toFixed(2)),
          sharpnessScore: c.sharpnessScore,
          thumbnailDataUrl: c.thumbnailDataUrl,
        })),
        bestIndex,
        outcome,
        sceneDelta,
        reason: log.reason,
        frameNumber: selected ? frameCounter + 1 : null,
      };
      buckets.push(bucket);
      options?.onBucket?.(bucket);

      if (selected) {
        frameCounter++;
        lastAcceptedGray = selected.gray;
        lastAcceptedOffset = sec;
        frames.push({
          frameNumber: frameCounter,
          offsetSec: sec,
          sharpnessScore: selected.sharpnessScore,
          sceneDelta,
          thumbnailDataUrl: selected.thumbnailDataUrl,
          imageBase64: selected.imageBase64,
          candidatesEvaluated: candidates.length,
          candidateScores: candidates.map((c) => c.sharpnessScore),
          winnerOffsetExact: Number(selected.offsetSecExact.toFixed(2)),
        });
      }
    }

    return {
      durationSec: Math.round(rawDuration),
      frames,
      logs,
      buckets,
    };
  } finally {
    video.src = "";
    if (shouldRevoke) {
      URL.revokeObjectURL(playableUrl);
    }
  }
}
