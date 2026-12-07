import type { ScenarioManifest } from "@/lib/types";
import { parseScenarioManifest } from "./telemetry";

/**
 * Built-in demo scenarios. Each clip is a scenario file in public/clips/*.scenario.json:
 *   { clipId, title, video, zone, startTime }
 * Add a new demo by dropping an MP4 + scenario file there and listing it here.
 */
export interface DemoClipSpec {
  label: string;
  scenarioPath: string;
  /** Used only for the synthetic fallback when the MP4 is missing. */
  scenarioKind: "FORD_LUNCH" | "FORD_NIGHT" | "MIDNIGHT_LOITERING";
}

export const DEMO_SCENARIOS = {
  FORD_MULTI_VISIT: {
    id: "ford-multi-visit",
    title: "Simulate Ford F150 (2 Daily Visits)",
    clips: [
      {
        label: "Visit 1 — Lunch Patrol (12:15 · Fleet Garage)",
        scenarioPath: "/clips/ford-lunch.scenario.json",
        scenarioKind: "FORD_LUNCH",
      },
      {
        label: "Visit 2 — Night Patrol (21:40 · Main Gate)",
        scenarioPath: "/clips/ford-night.scenario.json",
        scenarioKind: "FORD_NIGHT",
      },
    ] satisfies DemoClipSpec[],
  },
  MIDNIGHT_LOITERING: {
    id: "midnight-loitering",
    title: "Simulate Midnight Loitering (00:01)",
    clips: [
      {
        label: "Midnight Patrol (00:01 · Main Gate)",
        scenarioPath: "/clips/midnight-loitering.scenario.json",
        scenarioKind: "MIDNIGHT_LOITERING",
      },
    ] satisfies DemoClipSpec[],
  },
} as const;

export async function fetchManifest(path: string): Promise<ScenarioManifest> {
  const res = await fetch(path, {
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to load scenario file: ${path}`);
  }
  return parseScenarioManifest(await res.json());
}

export async function checkAssetExists(path: string): Promise<boolean> {
  try {
    const res = await fetch(path, {
      method: "HEAD",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
