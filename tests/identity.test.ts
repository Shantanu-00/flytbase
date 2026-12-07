import { describe, expect, it, vi } from "vitest";

const mockGenerateText = vi.fn();
vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return { ...actual, generateText: (...args: unknown[]) => mockGenerateText(...args) };
});

import { advanceClipContext, createEmptyClipContext } from "@/lib/agent/context";
import {
  appearanceSimilarity,
  assignTracks,
  matchAgainstDayMemory,
  nextEntityNumber,
  nextReidState,
  REID_MAX_ATTEMPTS,
  REID_MIN_CONFIDENCE,
  type DayEntityCandidate,
  type ObservedObject,
} from "@/lib/agent/identity";
import { entityTag, mintEntityKey } from "@/lib/agent/entity-tags";
import type { ClipContextState } from "@/lib/types";

const person = (over: Partial<ObservedObject> = {}): ObservedObject => ({
  trackRef: "new",
  category: "person",
  label: "Person in dark hoodie",
  appearance: "black hoodie, grey jeans, slim build",
  plateText: null,
  attributes: [],
  confidence: 0.9,
  activity: "standing",
  ...over,
});

/** A context that already follows one or more subjects seen at `sec`. */
function contextWith(objs: ObservedObject[], sec = 0): ClipContextState {
  const { objects, nextTrackNumber } = assignTracks({
    context: createEmptyClipContext(),
    observed: objs,
    offsetSec: sec,
  });
  return advanceClipContext({
    context: createEmptyClipContext(),
    frameNumber: 1,
    offsetSec: sec,
    simulatedTimestamp: "2026-12-08T00:01:00+05:30",
    sceneCaption: "x",
    updatedNarrative: "x",
    objects: objects.map((o, i) => ({ ...o, entityKey: `per-20261207-${i + 1}` })),
    nextTrackNumber,
  });
}

describe("in-clip tracking (assignTracks)", () => {
  it("keeps the track the VLM names, and carries the day identity forward", () => {
    const ctx = contextWith([person()]);
    const r = assignTracks({ context: ctx, observed: [person({ trackRef: "t1", activity: "pacing" })], offsetSec: 1 });
    expect(r.objects[0].trackId).toBe("T1");
    expect(r.objects[0].entityKey).toBe("per-20261207-1");
    expect(r.decisions[0].how).toBe("VLM_MATCHED");
    expect(r.nextTrackNumber).toBe(2);
  });

  it("re-attaches a subject the VLM called 'new' when exactly one recent track looks alike", () => {
    const ctx = contextWith([person()]);
    const r = assignTracks({
      context: ctx,
      observed: [person({ label: "Person in black hoodie", appearance: "black hoodie, gray jeans" })],
      offsetSec: 2,
    });
    expect(r.objects[0].trackId).toBe("T1");
    expect(r.decisions[0].how).toBe("APPEARANCE_FALLBACK");
  });

  it("does not guess when two similar tracks exist", () => {
    const ctx = contextWith([person(), person()]);
    const r = assignTracks({ context: ctx, observed: [person()], offsetSec: 1 });
    expect(r.objects[0].trackId).toBe("T3");
    expect(r.decisions[0].detail).toMatch(/ambiguous/);
  });

  it("never continues a track of a different category, or a stale one", () => {
    const ctx = contextWith([person()]);
    const car = assignTracks({
      context: ctx,
      observed: [{ ...person({ trackRef: "T1" }), category: "vehicle", label: "Blue pickup", appearance: "blue pickup" }],
      offsetSec: 1,
    });
    expect(car.objects[0].trackId).toBe("T2");
    const late = assignTracks({ context: ctx, observed: [person()], offsetSec: 10 });
    expect(late.objects[0].trackId).toBe("T2");
  });

  it("lets one track be claimed only once per frame", () => {
    const ctx = contextWith([person()]);
    const r = assignTracks({
      context: ctx,
      observed: [person({ trackRef: "T1" }), person({ trackRef: "T1", appearance: "red jacket" })],
      offsetSec: 1,
    });
    expect(r.objects.map((o) => o.trackId)).toEqual(["T1", "T2"]);
  });

  it("scores appearance with colour synonyms", () => {
    expect(appearanceSimilarity("navy Ford F-150", "blue ford f150")).toBe(1);
    expect(appearanceSimilarity("red sedan", "blue pickup")).toBe(0);
  });
});

describe("day-memory identity keys", () => {
  it("mints keys per operational day and shows short tags", () => {
    const key = mintEntityKey("vehicle", "2026-12-07", 1);
    expect(key).toBe("veh-20261207-1");
    expect(entityTag(key)).toBe("V1");
    expect(entityTag(mintEntityKey("person", "2026-12-07", 3))).toBe("P3");
    expect(entityTag("legacy-label")).toBe("legacy-label");
  });
});

describe("cross-patrol re-identification (matchAgainstDayMemory)", () => {
  const ford: DayEntityCandidate = {
    entityKey: "veh-20261207-1",
    tag: "V1",
    category: "vehicle",
    label: "Blue Ford F-150",
    appearance: "blue Ford F-150 crew cab pickup",
    plateText: "MH12AB1234",
    seenSummary: "seen 12:15:00 at Fleet Garage",
    thumbnailDataUrl: "data:image/jpeg;base64,AAAA",
  };
  const subject = {
    category: "vehicle" as const,
    label: "Dark pickup truck",
    appearance: "dark blue pickup",
    plateText: null as string | null,
    activity: "entering",
  };

  it("short-circuits on an exact plate match without calling the model", async () => {
    mockGenerateText.mockReset();
    const d = await matchAgainstDayMemory({
      subject: { ...subject, plateText: "mh 12 ab 1234" },
      currentFrameBase64: "BBBB",
      candidates: [ford],
    });
    expect(d).toMatchObject({ entityKey: "veh-20261207-1", method: "PLATE_MATCH" });
    expect(mockGenerateText).not.toHaveBeenCalled();
  });

  it("links on a confident visual match and rejects a weak one", async () => {
    mockGenerateText.mockReset();
    mockGenerateText.mockResolvedValueOnce({
      output: { matchEntityKey: "veh-20261207-1", confidence: 0.86, reasoning: "Same crew-cab F-150 body." },
    });
    const yes = await matchAgainstDayMemory({ subject, currentFrameBase64: "BBBB", candidates: [ford] });
    expect(yes).toMatchObject({ entityKey: "veh-20261207-1", method: "VISUAL_REID" });

    mockGenerateText.mockResolvedValueOnce({
      output: { matchEntityKey: "veh-20261207-1", confidence: REID_MIN_CONFIDENCE - 0.1, reasoning: "Maybe." },
    });
    const no = await matchAgainstDayMemory({ subject, currentFrameBase64: "BBBB", candidates: [ford] });
    expect(no.entityKey).toBeNull();
    expect(no.method).toBe("NO_MATCH");

    // The model is shown both images: current frame and the candidate's earlier frame.
    const content = mockGenerateText.mock.calls[0][0].messages[0].content as Array<{ type: string }>;
    expect(content.filter((c) => c.type === "file")).toHaveLength(2);
  });

  it("ignores a hallucinated entity key", async () => {
    mockGenerateText.mockReset();
    mockGenerateText.mockResolvedValueOnce({
      output: { matchEntityKey: "veh-20261207-9", confidence: 0.95, reasoning: "?" },
    });
    const d = await matchAgainstDayMemory({ subject, currentFrameBase64: "BBBB", candidates: [ford] });
    expect(d.entityKey).toBeNull();
  });
});

describe("re-ID retries on better views", () => {
  const miss = (confidence: number, best: string | null = "veh-20261207-1") => ({
    entityKey: null,
    method: "NO_MATCH" as const,
    confidence,
    reasoning: "far, rear view",
    bestEntityKey: best,
  });

  it("keeps the strongest near-miss as a possible match and stops after the attempt budget", () => {
    let st = nextReidState(undefined, miss(0.6));
    expect(st).toMatchObject({ attempts: 1, settled: false, possibleMatch: { confidence: 0.6 } });
    st = nextReidState(st, miss(0.45));
    expect(st.possibleMatch?.confidence).toBe(0.6);
    st = nextReidState(st, miss(0.65));
    expect(st.possibleMatch?.confidence).toBe(0.65);
    expect(st.attempts).toBe(REID_MAX_ATTEMPTS);
    expect(st.settled).toBe(true);
  });

  it("settles immediately on a link or when nothing can be compared", () => {
    expect(nextReidState(undefined, { entityKey: "veh-20261207-1", method: "VISUAL_REID", confidence: 0.8, reasoning: "" }).settled).toBe(true);
    expect(nextReidState(undefined, { entityKey: null, method: "NO_CANDIDATES", confidence: 1, reasoning: "" }).settled).toBe(true);
    expect(nextReidState(undefined, miss(0.2)).possibleMatch).toBeNull();
  });

  it("never reuses an identity number freed by a merge", () => {
    const keys = ["veh-20261207-1", "veh-20261207-3", "per-20261207-1"];
    expect(nextEntityNumber(keys, "vehicle", "2026-12-07")).toBe(4);
    expect(nextEntityNumber(keys, "person", "2026-12-07")).toBe(2);
    expect(nextEntityNumber(keys, "animal", "2026-12-07")).toBe(1);
  });
});
