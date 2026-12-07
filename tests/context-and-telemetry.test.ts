import { describe, expect, it } from "vitest";
import {
  advanceClipContext,
  createEmptyClipContext,
  normalizeClipContext,
} from "@/lib/agent/context";
import {
  addSecondsToIso,
  operationalDay,
  extractSimulatedDate,
  parseSimulatedHour,
  parseScenarioManifest,
  resolveTelemetryPacket,
} from "@/lib/video/telemetry";
import {
  isWithinHours,
  planToGps,
  SITE,
  zoneCenter,
} from "@/lib/site/site-plan";

describe("clip context (keyed by track id)", () => {
  it("upgrades pre-track snapshots without crashing", () => {
    const ctx = normalizeClipContext({ runningNarrative: "old", entityDwellMap: {}, recentFrames: [] });
    expect(ctx.nextTrackNumber).toBe(1);
    expect(ctx.runningNarrative).toBe("old");
    expect(normalizeClipContext(null).entityDwellMap).toEqual({});
  });

  it("preserves full-clip dwell and narrative across 20+ frames while keeping recentFrames capped at 3", () => {
    let ctx = createEmptyClipContext();

    for (let sec = 0; sec < 22; sec++) {
      ctx = advanceClipContext({
        context: ctx,
        frameNumber: sec + 1,
        offsetSec: sec,
        simulatedTimestamp: addSecondsToIso("2026-12-07T00:01:00+05:30", sec),
        sceneCaption: `Frame ${sec + 1}: person standing near main gate`,
        updatedNarrative:
          "00:01:00-present: One person in dark hoodie entered main gate view at 0s and lingered continuously.",
        objects: [
          {
            category: "person",
            label: "Person in dark hoodie",
            appearance: "dark hoodie, slim build",
            plateText: null,
            trackId: "T1",
            entityKey: "per-20261207-1",
            attributes: ["dark hoodie"],
            confidence: 0.92,
            activity: sec < 3 ? "approaching" : "loitering",
          },
        ],
      });
    }

    const tracked = ctx.entityDwellMap["T1"];
    expect(tracked).toBeDefined();
    expect(tracked.entityKey).toBe("per-20261207-1");
    expect(tracked.firstSeenSec).toBe(0);
    expect(tracked.lastSeenSec).toBe(21);
    expect(tracked.dwellSeconds).toBe(22);
    expect(tracked.sightingCount).toBe(22);
    expect(ctx.recentFrames).toHaveLength(3);
    expect(ctx.runningNarrative).toContain("entered main gate view at 0s");
  });

  it("isolates fresh clip contexts cleanly", () => {
    const clip1 = advanceClipContext({
      context: createEmptyClipContext(),
      frameNumber: 1,
      offsetSec: 0,
      simulatedTimestamp: "2026-12-07T12:15:00+05:30",
      sceneCaption: "Blue Ford F150 at garage",
      updatedNarrative: "Blue Ford F150 parked at garage at noon.",
      objects: [
        {
          category: "vehicle",
          label: "Blue Ford F150",
          appearance: "blue Ford F-150 pickup",
          plateText: null,
          trackId: "T1",
          entityKey: "veh-20261207-1",
          attributes: ["blue"],
          confidence: 0.95,
          activity: "parked",
        },
      ],
    });

    const clip2 = createEmptyClipContext();
    expect(clip2.runningNarrative).toBe("");
    expect(Object.keys(clip2.entityDwellMap)).toHaveLength(0);
    expect(Object.keys(clip1.entityDwellMap)).toHaveLength(1);
  });
});

describe("standalone & synthesized telemetry", () => {
  it("preserves local simulated clock and timezone offsets", () => {
    const ts = "2026-12-07T00:01:00+05:30";
    expect(parseSimulatedHour(ts)).toBe(0);
    expect(extractSimulatedDate(ts)).toBe("2026-12-07");
    expect(addSecondsToIso(ts, 12)).toBe("2026-12-07T00:01:12+05:30");
  });

  it("assigns 00:00-05:59 to the previous operational day (06:00 rollover)", () => {
    expect(operationalDay("2026-12-08T00:01:00+05:30")).toBe("2026-12-07");
    expect(operationalDay("2026-12-08T05:59:59+05:30")).toBe("2026-12-07");
    expect(operationalDay("2026-12-08T06:00:00+05:30")).toBe("2026-12-08");
    expect(operationalDay("2026-12-07T12:15:00+05:30")).toBe("2026-12-07");
  });

  it("derives per-frame telemetry from a minimal scenario + the site plan", () => {
    const manifest = parseScenarioManifest({
      clipId: "custom-upload-1",
      title: "Custom Upload",
      zone: "LOADING_DOCK",
      startTime: "2026-12-07T23:30:00+05:30",
    });

    const pkt = resolveTelemetryPacket(manifest, 4);
    expect(pkt.zone).toBe("LOADING_DOCK");
    expect(pkt.zoneName).toBe("Loading Dock");
    expect(pkt.droneId).toBe("FLYT-DOCK-01");
    expect(pkt.simulatedHour).toBe(23);
    expect(pkt.simulatedTimestamp).toBe("2026-12-07T23:30:04+05:30");
    expect(pkt.altitudeM).toBeCloseTo(18, 0);
    const c = zoneCenter("LOADING_DOCK");
    const center = planToGps(c.x, c.y);
    expect(pkt.lat).toBeCloseTo(center.lat, 4);
    expect(pkt.lng).toBeCloseTo(center.lng, 4);
  });

  it("rejects scenario files with unknown zones or malformed times", () => {
    expect(() =>
      parseScenarioManifest({ clipId: "x", title: "x", zone: "DRIVEWAY", startTime: "2026-12-07T10:00:00+05:30" }),
    ).toThrow(/zone/);
    expect(() =>
      parseScenarioManifest({ clipId: "x", title: "x", zone: "GARAGE", startTime: "10:00" }),
    ).toThrow(/startTime/);
  });
});

describe("site plan", () => {
  it("evaluates restricted hours including windows that wrap past midnight", () => {
    expect(isWithinHours(23, { start: 23, end: 5 })).toBe(true);
    expect(isWithinHours(2, { start: 23, end: 5 })).toBe(true);
    expect(isWithinHours(12, { start: 23, end: 5 })).toBe(false);
    expect(isWithinHours(12, { start: 0, end: 24 })).toBe(true);
    expect(isWithinHours(12, null)).toBe(false);
  });

  it("maps the plan's corners to GPS around the site origin", () => {
    expect(planToGps(0, 0)).toEqual({ lat: SITE.originLat, lng: SITE.originLng });
    const se = planToGps(SITE.widthM, SITE.heightM);
    expect(se.lat).toBeLessThan(SITE.originLat);
    expect(se.lng).toBeGreaterThan(SITE.originLng);
  });
});
