import { z } from "zod";
import {
  getZone,
  planToGps,
  SITE,
  zoneCenter,
  ZONE_IDS,
} from "@/lib/site/site-plan";
import type { FrameTelemetryPacket, ScenarioManifest } from "@/lib/types";

export const DEFAULT_DRONE_ID = "FLYT-DOCK-01";

/** Validates a scenario file so authoring mistakes surface as readable errors. */
export const ScenarioManifestSchema = z.object({
  clipId: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  video: z.string().min(1).optional(),
  zone: z.enum(ZONE_IDS),
  startTime: z
    .string()
    .regex(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/,
      "startTime must look like 2026-12-07T12:15:00+05:30",
    ),
  droneId: z.string().min(1).max(80).optional(),
});

export function parseScenarioManifest(raw: unknown): ScenarioManifest {
  const result = ScenarioManifestSchema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(
      `Invalid scenario: ${issue.path.join(".") || "file"} — ${issue.message}`,
    );
  }
  return result.data;
}

/**
 * Extracts simulated local hour (0-23) directly from ISO timestamp string
 * so timezone offsets like +05:30 are preserved regardless of server timezone.
 */
export function parseSimulatedHour(isoTimestamp: string): number {
  const match = isoTimestamp.match(/T(\d{2}):\d{2}:\d{2}/);
  if (match) {
    return Number.parseInt(match[1], 10);
  }
  const date = new Date(isoTimestamp);
  return Number.isNaN(date.getTime()) ? 12 : date.getHours();
}

export function extractSimulatedDate(isoTimestamp: string): string {
  const match = isoTimestamp.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) {
    return match[1];
  }
  return new Date().toISOString().slice(0, 10);
}

/**
 * Formats an ISO clock shifted forward by offsetSec while retaining the original timezone suffix.
 */
export function addSecondsToIso(baseIso: string, offsetSec: number): string {
  const match = baseIso.match(
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(.*)$/,
  );
  if (!match) {
    const d = new Date(Date.now() + offsetSec * 1000);
    return d.toISOString();
  }

  const [, datePart, hh, mm, ss, tz] = match;
  const totalSec =
    Number(hh) * 3600 + Number(mm) * 60 + Number(ss) + offsetSec;
  const wrapped = ((totalSec % 86400) + 86400) % 86400;
  const outH = String(Math.floor(wrapped / 3600)).padStart(2, "0");
  const outM = String(Math.floor((wrapped % 3600) / 60)).padStart(2, "0");
  const outS = String(wrapped % 60).padStart(2, "0");

  return `${datePart}T${outH}:${outM}:${outS}${tz || "Z"}`;
}

/**
 * Operational (security) day for a local timestamp: the day runs from SITE.dayRolloverHour to the
 * same hour next morning, so a 00:01 patrol belongs to the same day as the 21:40 one before it.
 */
export function operationalDay(isoTimestamp: string): string {
  const date = extractSimulatedDate(isoTimestamp);
  if (parseSimulatedHour(isoTimestamp) >= SITE.dayRolloverHour) return date;
  const [y, m, d] = date.split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 1, d - 1));
  return prev.toISOString().slice(0, 10);
}

export function formatShortSimTime(isoTimestamp: string): string {
  const match = isoTimestamp.match(/T(\d{2}:\d{2}:\d{2})/);
  return match ? match[1] : isoTimestamp;
}

/**
 * Telemetry for the frame at offsetSec. Time = startTime + offset; position = the zone's
 * centre on the site plan with a gentle hover orbit (±3 m) so the HUD reflects a live drone.
 */
export function resolveTelemetryPacket(
  manifest: ScenarioManifest,
  offsetSec: number,
): FrameTelemetryPacket {
  const zone = getZone(manifest.zone);
  const c = zoneCenter(manifest.zone);
  const gps = planToGps(
    c.x + Math.sin(offsetSec * 0.4) * 3,
    c.y + Math.cos(offsetSec * 0.4) * 3,
  );
  const simulatedTimestamp = addSecondsToIso(manifest.startTime, offsetSec);

  return {
    clipId: manifest.clipId,
    droneId: manifest.droneId ?? DEFAULT_DRONE_ID,
    offsetSec,
    zone: zone.id,
    zoneName: zone.name,
    lat: gps.lat,
    lng: gps.lng,
    altitudeM: Number(
      (zone.patrolAltitudeM + Math.sin(offsetSec * 0.5) * 0.3).toFixed(1),
    ),
    simulatedTimestamp,
    simulatedHour: parseSimulatedHour(simulatedTimestamp),
    simulatedDate: extractSimulatedDate(simulatedTimestamp),
    operationalDay: operationalDay(simulatedTimestamp),
  };
}
