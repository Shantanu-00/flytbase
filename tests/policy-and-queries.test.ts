import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatPoliciesForPrompt, SECURITY_POLICIES } from "@/lib/rules/policies";
import { createEmptyClipContext, advanceClipContext } from "@/lib/agent/context";
import { resolveTelemetryPacket } from "@/lib/video/telemetry";
import { formatDayMemoryForPrompt, type DayMemory } from "@/lib/agent/day-memory";
import type { ScenarioManifest } from "@/lib/types";

const mockGenerateText = vi.fn();

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ai")>();
  return {
    ...actual,
    generateText: (...args: unknown[]) => mockGenerateText(...args),
  };
});

import { runPolicyAnalyst } from "@/lib/agent/policy-analyst";

const FORD_DAY: DayMemory = {
  operationalDay: "2026-12-07",
  patrols: [
    { missionId: "m-lunch", title: "Lunch Patrol", zone: "GARAGE", startedAtSim: "2026-12-07T12:15:00+05:30", status: "COMPLETED", summary: "Blue Ford parked at the garage." },
    { missionId: "m-night", title: "Night Patrol", zone: "MAIN_GATE", startedAtSim: "2026-12-07T21:40:00+05:30", status: "RUNNING", summary: null },
  ],
  entities: [
    {
      entityKey: "veh-20261207-1",
      tag: "V1",
      category: "vehicle",
      label: "Blue Ford F150",
      sightingCount: 7,
      firstSeenAt: "2026-12-07T12:15:01+05:30",
      lastSeenAt: "2026-12-07T21:40:01+05:30",
      patrols: [
        { missionId: "m-lunch", startedAtSim: "2026-12-07T12:15:00+05:30", zone: "GARAGE" },
        { missionId: "m-night", startedAtSim: "2026-12-07T21:40:00+05:30", zone: "MAIN_GATE" },
      ],
    },
  ],
  alerts: [],
};

describe("security policy rules & Stage 2 Policy Analyst", () => {
  beforeEach(() => {
    mockGenerateText.mockReset();
  });

  it("exposes all core security policy intents for LLM evaluation", () => {
    const text = formatPoliciesForPrompt();
    expect(SECURITY_POLICIES.map((p) => p.ruleId)).toEqual([
      "RULE_NIGHT_LOITERING",
      "RULE_RESTRICTED_HOURS_ACCESS",
      "RULE_REPEAT_VEHICLE_ENTRY",
      "RULE_UNFORESEEN_HAZARD",
    ]);
    expect(text).toContain("MAIN_GATE");
    expect(text).toContain("22:00-05:00");
  });

  it("puts the site plan's zone security profiles into the Stage 2 prompt", async () => {
    mockGenerateText.mockResolvedValueOnce({
      output: { decision: "NORMAL", reasoning: "ok", alertsToRaise: [], curatedEventHint: null },
    });
    await runPolicyAnalyst({
      frameNumber: 1,
      sceneCaption: "Person at garage bay door.",
      objects: [],
      telemetry: resolveTelemetryPacket(
        { clipId: "c", title: "t", zone: "GARAGE", startTime: "2026-12-07T23:30:00+05:30" },
        0,
      ),
      context: createEmptyClipContext(),
      dayMemoryText: "(empty day)",
      alreadyAlertedKeys: [],
    });
    const prompt = mockGenerateText.mock.calls[0][0].prompt as string;
    expect(prompt).toContain("SITE PLAN");
    expect(prompt).toContain('LOADING_DOCK "Loading Dock"');
    expect(prompt).toMatch(/Zone: GARAGE "Fleet Garage" \| restricted right now: YES/);
  });

  it("passes full-clip dwell, telemetry, and Tier 4 history to Stage 2 and returns midnight loitering alert", async () => {
    mockGenerateText.mockResolvedValueOnce({
      output: {
        decision: "ALERT",
        reasoning:
          "Person remained near MAIN_GATE at 00:01:04 for 5s dwell during night hours.",
        alertsToRaise: [
          {
            ruleId: "RULE_NIGHT_LOITERING",
            severity: "CRITICAL",
            title: "Person loitering at main gate, 00:01.",
            reasoning: "Unidentified person pacing at closed gate at midnight.",
            recommendation:
              "Hold aerial hover at 25m over Main Gate and dispatch site security.",
          },
        ],
        curatedEventHint: {
          category: "LOITERING",
          summary: "00:01 — Person loitering near Main Gate (5s dwell). Alert raised.",
        },
      },
    });

    const manifest: ScenarioManifest = {
      clipId: "midnight-loitering-03",
      title: "Midnight Gate Patrol",
      zone: "MAIN_GATE",
      startTime: "2026-12-07T00:01:00+05:30",
    };

    const telemetry = resolveTelemetryPacket(manifest, 4);
    let ctx = createEmptyClipContext();
    for (let s = 0; s <= 4; s++) {
      ctx = advanceClipContext({
        context: ctx,
        frameNumber: s + 1,
        offsetSec: s,
        simulatedTimestamp: telemetry.simulatedTimestamp,
        sceneCaption: "Person in dark hoodie pacing near Main Gate.",
        updatedNarrative: "Person pacing near closed gate since 0s.",
        objects: [
          {
            category: "person",
            label: "Person in dark hoodie",
            appearance: "dark hoodie",
            plateText: null,
            trackId: "T1",
            entityKey: "per-20261207-1",
            attributes: ["dark hoodie"],
            confidence: 0.94,
            activity: "loitering",
          },
        ],
      });
    }

    const res = await runPolicyAnalyst({
      frameNumber: 5,
      sceneCaption: "Person in dark hoodie pacing near Main Gate.",
      objects: [
        {
          category: "person",
          label: "Person in dark hoodie",
          appearance: "dark hoodie",
          plateText: null,
          trackId: "T1",
          entityKey: "per-20261207-1",
          attributes: ["dark hoodie"],
          confidence: 0.94,
          activity: "loitering",
        },
      ],
      telemetry,
      context: ctx,
      dayMemoryText: "(empty day)",
      alreadyAlertedKeys: [],
    });

    expect(res.decision).toBe("ALERT");
    expect(res.alertsToRaise[0].severity).toBe("CRITICAL");
    expect(res.alertsToRaise[0].title).toContain("loitering");
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    const callArg = mockGenerateText.mock.calls[0][0] as { prompt: string };
    expect(callArg.prompt).toContain("dwellSeconds=5s");
    expect(callArg.prompt).toContain("simulatedHour=0");
    expect(callArg.prompt).toContain("RULE_NIGHT_LOITERING");
  });

  it("includes Tier 4 repeat sighting count in Stage 2 prompt for second Ford F150 visit", async () => {
    mockGenerateText.mockResolvedValueOnce({
      output: {
        decision: "NOTABLE_EVENT",
        reasoning: "Blue Ford F150 matched second distinct patrol today.",
        alertsToRaise: [
          {
            ruleId: "RULE_REPEAT_VEHICLE_ENTRY",
            severity: "MEDIUM",
            title: "Blue Ford F150 entered twice today (12:15 & 21:40).",
            reasoning: "Same vehicle spotted in Garage at 12:15 and Main Gate at 21:40.",
            recommendation: "Verify against authorized visitor or delivery log.",
          },
        ],
        curatedEventHint: {
          category: "VEHICLE",
          summary:
            "21:40 — Blue Ford F150 spotted at Main Gate (Entered twice today).",
        },
      },
    });

    const manifest: ScenarioManifest = {
      clipId: "ford-night-02",
      title: "Night Patrol",
      zone: "MAIN_GATE",
      startTime: "2026-12-07T21:40:00+05:30",
    };

    const res = await runPolicyAnalyst({
      frameNumber: 2,
      sceneCaption: "Blue Ford F150 at Main Gate.",
      objects: [
        {
          category: "vehicle",
          label: "Blue Ford F150",
          appearance: "blue Ford F-150 pickup",
          plateText: null,
          trackId: "T1",
          entityKey: "veh-20261207-1",
          attributes: ["blue", "pickup"],
          confidence: 0.96,
          activity: "entering",
        },
      ],
      telemetry: resolveTelemetryPacket(manifest, 1),
      context: createEmptyClipContext(),
      dayMemoryText: formatDayMemoryForPrompt(FORD_DAY, {
        currentMissionId: "m-night",
        entityKeysInFrame: ["veh-20261207-1"],
      }),
      alreadyAlertedKeys: [],
    });

    expect(res.alertsToRaise[0].ruleId).toBe("RULE_REPEAT_VEHICLE_ENTRY");
    const callArg = mockGenerateText.mock.calls[0][0] as { prompt: string };
    expect(callArg.prompt).toContain("TODAY'S MEMORY");
    expect(callArg.prompt).toMatch(/V1 \[veh-20261207-1\] vehicle "Blue Ford F150" — seen in 2 patrol\(s\) today: 12:15:00 Fleet Garage, 21:40:00 Main Gate \(current\).*IN THIS FRAME/);
  });
});
