import type { ClipContextState, DetectedObject } from "@/lib/types";

export function createEmptyClipContext(): ClipContextState {
  return {
    runningNarrative: "",
    entityDwellMap: {},
    recentFrames: [],
    nextTrackNumber: 1,
  };
}

/** Older snapshots (before tracks existed) are upgraded to the current shape. */
export function normalizeClipContext(
  raw: Partial<ClipContextState> | null | undefined,
): ClipContextState {
  const base = createEmptyClipContext();
  if (!raw) return base;
  const tracks = Object.values(raw.entityDwellMap ?? {}).filter(
    (t) => typeof t?.trackId === "string",
  );
  return {
    runningNarrative: raw.runningNarrative ?? "",
    entityDwellMap: Object.fromEntries(tracks.map((t) => [t.trackId, t])),
    recentFrames: raw.recentFrames ?? [],
    nextTrackNumber: raw.nextTrackNumber ?? tracks.length + 1,
  };
}

/**
 * Folds one analysed frame into the clip's working memory. Dwell is tracked per trackId —
 * the identity the tracker assigned — never per label text, so wording drift between frames
 * ("standing at gate" → "walking beside gate") cannot split one subject into several.
 */
export function advanceClipContext(params: {
  context: ClipContextState;
  frameNumber: number;
  offsetSec: number;
  simulatedTimestamp: string;
  sceneCaption: string;
  updatedNarrative: string;
  objects: DetectedObject[];
  nextTrackNumber?: number;
}): ClipContextState {
  const {
    context,
    frameNumber,
    offsetSec,
    simulatedTimestamp,
    sceneCaption,
    updatedNarrative,
    objects,
  } = params;

  const nextDwellMap = { ...context.entityDwellMap };

  for (const obj of objects) {
    const existing = nextDwellMap[obj.trackId];
    if (existing) {
      const nextActions = existing.actions.includes(obj.activity)
        ? existing.actions
        : [...existing.actions.slice(-5), obj.activity];

      nextDwellMap[obj.trackId] = {
        ...existing,
        entityKey: obj.entityKey || existing.entityKey,
        plateText: obj.plateText ?? existing.plateText,
        lastSeenSec: offsetSec,
        dwellSeconds: Math.max(1, offsetSec - existing.firstSeenSec + 1),
        sightingCount: existing.sightingCount + 1,
        actions: nextActions,
      };
    } else {
      nextDwellMap[obj.trackId] = {
        trackId: obj.trackId,
        entityKey: obj.entityKey || null,
        displayLabel: obj.label,
        appearance: obj.appearance,
        plateText: obj.plateText,
        category: obj.category,
        firstSeenSec: offsetSec,
        lastSeenSec: offsetSec,
        dwellSeconds: 1,
        sightingCount: 1,
        actions: [obj.activity],
      };
    }
  }

  const nextRecent = [
    ...context.recentFrames,
    {
      frameNumber,
      offsetSec,
      simulatedTimestamp,
      sceneCaption,
      objectLabels: objects.map((o) => `${o.trackId} ${o.label} (${o.activity})`),
    },
  ].slice(-3);

  return {
    runningNarrative: updatedNarrative.trim() || context.runningNarrative,
    entityDwellMap: nextDwellMap,
    recentFrames: nextRecent,
    nextTrackNumber: params.nextTrackNumber ?? context.nextTrackNumber,
  };
}
