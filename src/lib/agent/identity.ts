import { generateText, Output } from "ai";
import { z } from "zod";
import { getPolicyAnalystModel } from "./bedrock";
import type {
  ClipContextState,
  DetectedObject,
  ObjectCategory,
  TrackReidState,
} from "@/lib/types";
import { entityTag, mintEntityKey } from "./entity-tags";

export { entityTag, mintEntityKey } from "./entity-tags";

/* ───────────────────────── Part 1 · in-clip tracking (deterministic) ───────────────────────── */

/** What Stage 1 returns per object before the tracker has run. */
export type ObservedObject = Omit<DetectedObject, "trackId" | "entityKey"> & {
  /** Stage 1's association: an existing track id ("T1") or "new". */
  trackRef: string;
};

export interface TrackDecision {
  trackId: string;
  how: "VLM_MATCHED" | "APPEARANCE_FALLBACK" | "NEW_TRACK";
  detail: string;
}

/** Tracks seen this recently can still be continued (seconds). */
export const TRACK_CONTINUITY_SEC = 3;
export const APPEARANCE_MERGE_THRESHOLD = 0.5;

const COLOR_SYNONYMS: Record<string, string> = {
  navy: "blue",
  cobalt: "blue",
  "dark-blue": "blue",
  grey: "gray",
  silver: "gray",
};
const STOPWORDS = new Set([
  "a", "an", "the", "with", "and", "of", "in", "on", "at", "to", "is", "its",
  "dark", "light", "style", "visible", "seen", "from", "behind", "front",
]);

function appearanceTokens(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/f[\s-]?150/g, "f150")
    .replace(/dark[\s-]blue/g, "blue")
    .split(/[^a-z0-9]+/)
    .map((t) => COLOR_SYNONYMS[t] ?? t)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
  return new Set(tokens);
}

/** Jaccard overlap of normalised appearance words (0..1). */
export function appearanceSimilarity(a: string, b: string): number {
  const ta = appearanceTokens(a);
  const tb = appearanceTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / (ta.size + tb.size - shared);
}

/**
 * Turns Stage 1's per-object associations into stable track ids.
 * 1. Trust the VLM's trackRef when it names a live track of the same category not already
 *    claimed in this frame (the VLM saw the previous frame image, so it is best placed to judge).
 * 2. If the VLM said "new" but exactly one recent same-category track looks alike, continue it —
 *    a guard against the VLM losing a subject between seconds.
 * 3. Otherwise mint a new track id.
 */
export function assignTracks(params: {
  context: ClipContextState;
  observed: ObservedObject[];
  offsetSec: number;
}): {
  objects: Array<Omit<DetectedObject, "entityKey"> & { entityKey: string }>;
  decisions: TrackDecision[];
  nextTrackNumber: number;
} {
  const { context, observed, offsetSec } = params;
  const tracks = Object.values(context.entityDwellMap);
  const claimed = new Set<string>();
  let nextTrackNumber = context.nextTrackNumber;
  const decisions: TrackDecision[] = [];

  const recentSameCategory = (category: ObjectCategory) =>
    tracks.filter(
      (t) =>
        t.category === category &&
        offsetSec - t.lastSeenSec <= TRACK_CONTINUITY_SEC &&
        !claimed.has(t.trackId),
    );

  const objects = observed.map((obj) => {
    const { trackRef, ...rest } = obj;
    const ref = trackRef?.trim().toUpperCase();
    const named = tracks.find((t) => t.trackId === ref);
    let trackId: string;

    if (named && named.category === obj.category && !claimed.has(named.trackId)) {
      trackId = named.trackId;
      decisions.push({ trackId, how: "VLM_MATCHED", detail: `VLM continued ${trackId}` });
    } else {
      const lookalikes = recentSameCategory(obj.category)
        .map((t) => ({
          t,
          sim: appearanceSimilarity(
            `${obj.label} ${obj.appearance}`,
            `${t.displayLabel} ${t.appearance}`,
          ),
        }))
        .filter((x) => x.sim >= APPEARANCE_MERGE_THRESHOLD);

      if (lookalikes.length === 1) {
        trackId = lookalikes[0].t.trackId;
        decisions.push({
          trackId,
          how: "APPEARANCE_FALLBACK",
          detail: `VLM said "${trackRef}", but it matches recent ${trackId} (similarity ${lookalikes[0].sim.toFixed(2)})`,
        });
      } else {
        trackId = `T${nextTrackNumber++}`;
        decisions.push({
          trackId,
          how: "NEW_TRACK",
          detail:
            lookalikes.length > 1
              ? `ambiguous: ${lookalikes.length} similar tracks, started ${trackId}`
              : `new subject, started ${trackId}`,
        });
      }
    }

    claimed.add(trackId);
    const existing = context.entityDwellMap[trackId];
    return { ...rest, trackId, entityKey: existing?.entityKey ?? "" };
  });

  return { objects, decisions, nextTrackNumber };
}

/* ───────────────────────── Part 2 · cross-clip re-identification ───────────────────────── */

/** Next re-ID state for a track after one attempt. Keeps the strongest near-miss seen so far. */
export function nextReidState(
  prev: TrackReidState | undefined,
  decision: IdentityDecision,
): TrackReidState {
  const attempts = (prev?.attempts ?? 0) + 1;
  if (decision.entityKey || decision.method === "NO_CANDIDATES") {
    return { attempts, settled: true, possibleMatch: null };
  }
  const candidate =
    decision.bestEntityKey && decision.confidence >= REID_POSSIBLE_CONFIDENCE
      ? { entityKey: decision.bestEntityKey, confidence: decision.confidence, reasoning: decision.reasoning }
      : null;
  const possibleMatch =
    prev?.possibleMatch && (!candidate || prev.possibleMatch.confidence >= candidate.confidence)
      ? prev.possibleMatch
      : candidate;
  return { attempts, settled: attempts >= REID_MAX_ATTEMPTS, possibleMatch };
}

/** Next free identity number for a category, so a merged-away number is never reused. */
export function nextEntityNumber(existingKeys: string[], category: ObjectCategory, opDay: string): number {
  const prefix = mintEntityKey(category, opDay, 0).slice(0, -1);
  const used = existingKeys
    .filter((k) => k.startsWith(prefix))
    .map((k) => Number(k.slice(prefix.length)))
    .filter((n) => Number.isFinite(n));
  return used.length > 0 ? Math.max(...used) + 1 : 1;
}

export interface DayEntityCandidate {
  entityKey: string;
  tag: string;
  category: ObjectCategory;
  label: string;
  appearance: string;
  plateText: string | null;
  seenSummary: string;
  thumbnailDataUrl: string | null;
}

export interface IdentityDecision {
  entityKey: string | null;
  method: "PLATE_MATCH" | "VISUAL_REID" | "NO_CANDIDATES" | "NO_MATCH";
  confidence: number;
  reasoning: string;
  /** On NO_MATCH: the candidate the model leaned towards, if any (a "possible match"). */
  bestEntityKey?: string | null;
}

export const REID_MIN_CONFIDENCE = 0.7;
/** Near-misses at or above this are kept as a "possible match" and retried. */
export const REID_POSSIBLE_CONFIDENCE = 0.4;
/** Total re-ID attempts per track (first frame + retries on better views). */
export const REID_MAX_ATTEMPTS = 3;

function normalisePlate(p: string | null | undefined): string | null {
  const v = p?.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return v && v.length >= 4 ? v : null;
}

const ReidSchema = z.object({
  matchEntityKey: z
    .string()
    .nullable()
    .describe("entityKey of the candidate that is the SAME individual, or null if none is."),
  confidence: z.number().min(0).max(1),
  reasoning: z
    .string()
    .describe("1-2 sentences: which stable features match or differ (make/model, body shape, colour under this lighting, plate, clothing, build)."),
});

/**
 * Decides whether a newly tracked subject is someone/something already in today's memory.
 * Plate text is an exact shortcut; otherwise the model compares the current frame against each
 * candidate's best earlier frame, side by side, and must clear REID_MIN_CONFIDENCE to link.
 */
export async function matchAgainstDayMemory(params: {
  subject: {
    category: ObjectCategory;
    label: string;
    appearance: string;
    plateText: string | null;
    activity: string;
  };
  currentFrameBase64: string;
  candidates: DayEntityCandidate[];
}): Promise<IdentityDecision> {
  const { subject, currentFrameBase64, candidates } = params;
  if (candidates.length === 0) {
    return { entityKey: null, method: "NO_CANDIDATES", confidence: 1, reasoning: `No ${subject.category} seen earlier today.` };
  }

  const plate = normalisePlate(subject.plateText);
  if (plate) {
    const byPlate = candidates.find((c) => normalisePlate(c.plateText) === plate);
    if (byPlate) {
      return {
        entityKey: byPlate.entityKey,
        method: "PLATE_MATCH",
        confidence: 0.99,
        reasoning: `Licence plate ${plate} matches ${byPlate.tag}.`,
      };
    }
  }

  const shown = candidates.slice(0, 3);
  const content: Array<
    { type: "text"; text: string } | { type: "file"; mediaType: "image/jpeg"; data: string }
  > = [
    {
      type: "text",
      text: [
        `You are the identity resolver for a drone security system. Decide whether the ${subject.category} described below,`,
        `visible in IMAGE 0 (current patrol), is the SAME individual as one of today's earlier sightings shown in the candidate images.`,
        `Patrols happen at different times, angles and lighting (day vs night, headlights, sodium lamps): judge stable features`,
        `(make/model and body shape for vehicles; clothing, build and carried items for people; plates when legible), not momentary pose or lighting tint.`,
        `Only return a match when the evidence clearly supports it. Return null when unsure.`,
        ``,
        `IMAGE 0 subject: "${subject.label}" — ${subject.appearance}; currently ${subject.activity}${subject.plateText ? `; plate ${subject.plateText}` : ""}.`,
      ].join("\n"),
    },
    { type: "file", mediaType: "image/jpeg", data: currentFrameBase64 },
  ];
  shown.forEach((c, i) => {
    content.push({
      type: "text",
      text: `CANDIDATE ${i + 1} — entityKey=${c.entityKey} (${c.tag}): "${c.label}" — ${c.appearance}${c.plateText ? `; plate ${c.plateText}` : ""}; ${c.seenSummary}.${c.thumbnailDataUrl ? " Its earlier frame:" : " (no image)"}`,
    });
    const b64 = c.thumbnailDataUrl?.split(",")[1];
    if (b64) content.push({ type: "file", mediaType: "image/jpeg", data: b64 });
  });

  const { output } = await generateText({
    model: getPolicyAnalystModel(),
    timeout: 30_000,
    maxRetries: 1,
    output: Output.object({ schema: ReidSchema }),
    messages: [{ role: "user", content }],
  });

  const valid = shown.some((c) => c.entityKey === output.matchEntityKey);
  if (valid && output.confidence >= REID_MIN_CONFIDENCE) {
    return {
      entityKey: output.matchEntityKey,
      method: "VISUAL_REID",
      confidence: output.confidence,
      reasoning: output.reasoning,
    };
  }
  return {
    entityKey: null,
    method: "NO_MATCH",
    confidence: output.confidence,
    bestEntityKey: valid ? output.matchEntityKey : null,
    reasoning: valid
      ? `Best match ${entityTag(output.matchEntityKey as string)} only at confidence ${output.confidence.toFixed(2)} (< ${REID_MIN_CONFIDENCE}): ${output.reasoning}`
      : output.reasoning,
  };
}
