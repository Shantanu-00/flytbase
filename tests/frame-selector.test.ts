import { describe, expect, it } from "vitest";
import {
  computeEdgeSharpness,
  computeMeanDelta,
  selectBestCandidateForSecond,
  type SharpnessCandidate,
} from "@/lib/video/frame-selector";

function makeCheckerboard(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      buf[y * width + x] = (x + y) % 2 === 0 ? 220 : 30;
    }
  }
  return buf;
}

function makeFlatGray(width: number, height: number, value = 120): Uint8Array {
  return new Uint8Array(width * height).fill(value);
}

describe("frame-selector sharpness & heartbeat logic", () => {
  it("scores sharp high-contrast edges higher than blurred/flat frames", () => {
    const sharp = makeCheckerboard(40, 30);
    const blurry = makeFlatGray(40, 30, 125);

    const sharpScore = computeEdgeSharpness(sharp, 40, 30);
    const blurryScore = computeEdgeSharpness(blurry, 40, 30);

    expect(sharpScore).toBeGreaterThan(150);
    expect(blurryScore).toBe(0);
  });

  it("picks the sharpest candidate in a 1-second bucket and rejects blurry windows", () => {
    const sharp = makeCheckerboard(20, 15);
    const blurry = makeFlatGray(20, 15, 100);

    const candidates: SharpnessCandidate[] = [
      {
        offsetSecExact: 1.05,
        gray: blurry,
        sharpnessScore: 2.1,
        thumbnailDataUrl: "data:image/jpeg;base64,blur",
        imageBase64: "blur",
      },
      {
        offsetSecExact: 1.35,
        gray: sharp,
        sharpnessScore: 92.5,
        thumbnailDataUrl: "data:image/jpeg;base64,sharp",
        imageBase64: "sharp",
      },
    ];

    const res = selectBestCandidateForSecond({
      offsetSec: 1,
      candidates,
      lastAcceptedGray: null,
      secondsSinceLastAccepted: 1,
      hasActiveTrackedEntity: false,
      minSharpnessFloor: 10,
    });

    expect(res.selected?.imageBase64).toBe("sharp");
    expect(res.log.accepted).toBe(true);

    const rejected = selectBestCandidateForSecond({
      offsetSec: 2,
      candidates: [candidates[0]],
      lastAcceptedGray: sharp,
      secondsSinceLastAccepted: 1,
      hasActiveTrackedEntity: false,
      minSharpnessFloor: 10,
    });

    expect(rejected.selected).toBeNull();
    expect(rejected.log.accepted).toBe(false);
    expect(rejected.log.reason).toContain("Dropped blurred window");
  });

  it("skips static empty background frames only until heartbeat, but never skips when tracking an active entity", () => {
    const frameA = makeCheckerboard(20, 15);
    const frameB = new Uint8Array(frameA); // identical frame (delta = 0)

    expect(computeMeanDelta(frameA, frameB)).toBe(0);

    const candidate: SharpnessCandidate = {
      offsetSecExact: 3.05,
      gray: frameB,
      sharpnessScore: 80,
      thumbnailDataUrl: "data:image/jpeg;base64,same",
      imageBase64: "same",
    };

    const skipped = selectBestCandidateForSecond({
      offsetSec: 3,
      candidates: [candidate],
      lastAcceptedGray: frameA,
      secondsSinceLastAccepted: 1,
      hasActiveTrackedEntity: false,
      minSharpnessFloor: 10,
      minSceneDelta: 2,
      emptyHeartbeatSec: 2,
    });
    expect(skipped.selected).toBeNull();

    const keptForLoitering = selectBestCandidateForSecond({
      offsetSec: 3,
      candidates: [candidate],
      lastAcceptedGray: frameA,
      secondsSinceLastAccepted: 1,
      hasActiveTrackedEntity: true,
      minSharpnessFloor: 10,
      minSceneDelta: 2,
      emptyHeartbeatSec: 2,
    });
    expect(keptForLoitering.selected).not.toBeNull();
  });
});
