/**
 * The demo site: one compact industrial plant with six patrol zones.
 *
 * This file is the single source of truth for zones. Everything else derives from it:
 * - telemetry (GPS + patrol altitude are computed from a zone's position on the plan),
 * - the policy rules (which zones are loiter-watched / time-restricted),
 * - the dashboard map and the upload zone picker.
 *
 * To model a different site, edit this file; scenarios only reference a zone id.
 */

export const ZONE_IDS = [
  "MAIN_GATE",
  "GARAGE",
  "PARKING",
  "WAREHOUSE",
  "LOADING_DOCK",
  "PERIMETER_NORTH",
] as const;

export type ZoneId = (typeof ZONE_IDS)[number];

/** Local hours [start, end) during which a zone is closed. end < start wraps past midnight. */
export interface RestrictedHours {
  start: number;
  end: number;
}

export interface SiteZone {
  id: ZoneId;
  name: string;
  /** What normally exists in this area — given to the models as context, not as visual evidence. */
  description: string;
  /** Rectangle on the plan, in metres from the plan's top-left corner (north is up). */
  rect: { x: number; y: number; w: number; h: number };
  patrolAltitudeM: number;
  security: {
    /** People lingering here at night are a loitering concern. */
    loiterWatch: boolean;
    /** Any person or unrecognised vehicle here during these hours is unauthorised access. null = open. */
    restrictedHours: RestrictedHours | null;
    /** Expected, normal activity — helps the analyst avoid false alarms. */
    normalActivity: string;
  };
}

export const SITE = {
  id: "sector-7-plant",
  name: "Sector 7 Logistics Plant",
  /** Plan size in metres. */
  widthM: 400,
  heightM: 260,
  /** The security "day" starts at this local hour: 00:01 belongs to the previous evening's day. */
  dayRolloverHour: 6,
  /** GPS of the plan's top-left corner (north-west). */
  originLat: 18.5225,
  originLng: 73.8555,
  /** Internal service road drawn on the map (polyline, metres). */
  road: [
    [75, 250],
    [75, 195],
    [120, 195],
    [295, 195],
    [295, 115],
  ] as Array<[number, number]>,
} as const;

export const SITE_ZONES: Record<ZoneId, SiteZone> = {
  MAIN_GATE: {
    id: "MAIN_GATE",
    name: "Main Gate",
    description:
      "Guarded site entrance on the south fence: guardhouse, barrier / sliding gate, bollards and floodlights.",
    rect: { x: 40, y: 205, w: 70, h: 45 },
    patrolAltitudeM: 14,
    security: {
      loiterWatch: true,
      restrictedHours: null,
      normalActivity:
        "Vehicles queueing at the barrier and staff arriving or leaving at any hour.",
    },
  },
  GARAGE: {
    id: "GARAGE",
    name: "Fleet Garage",
    description:
      "Fleet service building with numbered roll-up bays, marked parking stalls, bollards and a chain-link side gate.",
    rect: { x: 20, y: 105, w: 90, h: 80 },
    patrolAltitudeM: 14,
    security: {
      loiterWatch: false,
      restrictedHours: { start: 23, end: 5 },
      normalActivity: "Fleet vehicles parking, servicing and departing during the day.",
    },
  },
  PARKING: {
    id: "PARKING",
    name: "Staff Parking",
    description: "Open staff and visitor car park just inside the main gate.",
    rect: { x: 125, y: 205, w: 125, h: 45 },
    patrolAltitudeM: 18,
    security: {
      loiterWatch: true,
      restrictedHours: null,
      normalActivity: "Cars parking and people walking to and from vehicles.",
    },
  },
  WAREHOUSE: {
    id: "WAREHOUSE",
    name: "Warehouse",
    description: "Main storage building with personnel doors along its walls.",
    rect: { x: 130, y: 45, w: 150, h: 135 },
    patrolAltitudeM: 25,
    security: {
      loiterWatch: true,
      restrictedHours: { start: 22, end: 6 },
      normalActivity: "Staff entering and leaving during working hours.",
    },
  },
  LOADING_DOCK: {
    id: "LOADING_DOCK",
    name: "Loading Dock",
    description: "East-side truck dock: dock doors, trailer bays and forklift lanes.",
    rect: { x: 300, y: 45, w: 80, h: 135 },
    patrolAltitudeM: 18,
    security: {
      loiterWatch: false,
      restrictedHours: { start: 22, end: 5 },
      normalActivity: "Trucks docking, forklifts and dock workers during the day.",
    },
  },
  PERIMETER_NORTH: {
    id: "PERIMETER_NORTH",
    name: "North Perimeter",
    description: "Fence line and patrol track along the north boundary, behind the buildings.",
    rect: { x: 20, y: 12, w: 360, h: 25 },
    patrolAltitudeM: 22,
    security: {
      loiterWatch: true,
      restrictedHours: { start: 0, end: 24 },
      normalActivity: "No routine activity; only scheduled security patrols.",
    },
  },
};

export function isZoneId(value: unknown): value is ZoneId {
  return typeof value === "string" && (ZONE_IDS as readonly string[]).includes(value);
}

export function getZone(id: ZoneId): SiteZone {
  return SITE_ZONES[id];
}

/** Metres-on-plan → GPS. Small-area approximation, fine for a 400 m site. */
export function planToGps(xM: number, yM: number): { lat: number; lng: number } {
  const metresPerDegLat = 111_320;
  const metresPerDegLng = 111_320 * Math.cos((SITE.originLat * Math.PI) / 180);
  return {
    lat: Number((SITE.originLat - yM / metresPerDegLat).toFixed(6)),
    lng: Number((SITE.originLng + xM / metresPerDegLng).toFixed(6)),
  };
}

export function zoneCenter(id: ZoneId): { x: number; y: number } {
  const r = SITE_ZONES[id].rect;
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
}

export function isWithinHours(hour: number, hours: RestrictedHours | null): boolean {
  if (!hours) return false;
  if (hours.start === 0 && hours.end === 24) return true;
  return hours.start < hours.end
    ? hour >= hours.start && hour < hours.end
    : hour >= hours.start || hour < hours.end;
}

function formatHours(hours: RestrictedHours | null): string {
  if (!hours) return "open 24h";
  if (hours.start === 0 && hours.end === 24) return "restricted at all hours";
  const pad = (h: number) => `${String(h).padStart(2, "0")}:00`;
  return `restricted ${pad(hours.start)}-${pad(hours.end)}`;
}

/** Compact site table for the Policy Analyst (Stage 2). */
export function formatSitePlanForPrompt(): string {
  return ZONE_IDS.map((id) => {
    const z = SITE_ZONES[id];
    return `- ${z.id} "${z.name}": ${z.description} | ${formatHours(z.security.restrictedHours)} | loiter-watch: ${z.security.loiterWatch ? "yes" : "no"} | normal: ${z.security.normalActivity}`;
  }).join("\n");
}

/** Day part from the simulated hour, so the VLM knows what lighting to expect. */
export function dayPart(hour: number): "night" | "morning" | "afternoon" | "evening" {
  if (hour < 5 || hour >= 22) return "night";
  if (hour < 12) return "morning";
  if (hour < 18) return "afternoon";
  return "evening";
}
