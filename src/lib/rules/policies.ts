import type { AlertSeverity } from "@/lib/types";
import { formatSitePlanForPrompt, SITE_ZONES, ZONE_IDS } from "@/lib/site/site-plan";

export interface SecurityPolicyRule {
  ruleId: string;
  name: string;
  defaultSeverity: AlertSeverity;
  policyIntent: string;
}

const loiterWatchedZones = ZONE_IDS.filter(
  (id) => SITE_ZONES[id].security.loiterWatch,
).join(", ");

/**
 * Rules are written against zone *properties* from the site plan (loiter-watch, restricted
 * hours) rather than hard-coded zone names, so they keep working when the site plan changes.
 */
export const SECURITY_POLICIES: SecurityPolicyRule[] = [
  {
    ruleId: "RULE_NIGHT_LOITERING",
    name: "Night Loitering in a Watched Zone",
    defaultSeverity: "CRITICAL",
    policyIntent: `Trigger CRITICAL when a person is in a loiter-watch zone (currently ${loiterWatchedZones}) during night hours (22:00-05:00 local simulated time) and lingers (dwellSeconds >= 4, or pacing/loitering behaviour near a gate, fence or door). Format the title like 'Person loitering at main gate, 00:01.'`,
  },
  {
    ruleId: "RULE_RESTRICTED_HOURS_ACCESS",
    name: "Access During a Zone's Restricted Hours",
    defaultSeverity: "HIGH",
    policyIntent:
      "Trigger HIGH when any person or unrecognised vehicle is present in a zone during that zone's restricted hours from the SITE PLAN (e.g. Fleet Garage 23:00-05:00, North Perimeter at all hours).",
  },
  {
    ruleId: "RULE_REPEAT_VEHICLE_ENTRY",
    name: "Repeat Vehicle Sighting Same Day",
    defaultSeverity: "MEDIUM",
    policyIntent:
      "Trigger MEDIUM when a vehicle's entityKey appears in priorMissionSightings from an earlier mission on the same simulated day (total distinct missions >= 2). Include the exact prior time/zone and state that the vehicle entered multiple times today.",
  },
  {
    ruleId: "RULE_UNFORESEEN_HAZARD",
    name: "Unforeseen Security or Safety Hazard",
    defaultSeverity: "HIGH",
    policyIntent:
      "Trigger HIGH or CRITICAL for any unexpected urgent threat or safety hazard (e.g., climbing fence/gate, forced entry, visible tools/weapons, fire, smoke, collision) regardless of time of day.",
  },
];

export function formatPoliciesForPrompt(): string {
  return SECURITY_POLICIES.map(
    (r) => `- ${r.ruleId} [${r.defaultSeverity}] (${r.name}): ${r.policyIntent}`,
  ).join("\n");
}

export { formatSitePlanForPrompt };
