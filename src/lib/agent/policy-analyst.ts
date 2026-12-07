import { generateText, Output } from "ai";
import { z } from "zod";
import { getPolicyAnalystModel } from "./bedrock";
import {
  formatPoliciesForPrompt,
  formatSitePlanForPrompt,
} from "@/lib/rules/policies";
import { getZone, isWithinHours } from "@/lib/site/site-plan";
import { entityTag } from "./identity";
import type {
  ClipContextState,
  DetectedObject,
  FrameTelemetryPacket,
  PolicyEvaluationAlert,
} from "@/lib/types";

const PolicyAnalystSchema = z.object({
  decision: z.enum(["NORMAL", "NOTABLE_EVENT", "ALERT"]),
  reasoning: z
    .string()
    .describe(
      "Concise 1-2 sentence explanation weighing visual detections, dwell time, telemetry (time/zone/altitude), and prior sightings.",
    ),
  alertsToRaise: z
    .array(
      z.object({
        ruleId: z.string(),
        severity: z.enum(["INFO", "MEDIUM", "HIGH", "CRITICAL"]),
        title: z
          .string()
          .describe(
            "Short clear headline, e.g. 'Person loitering at main gate, 00:01.' or 'Blue Ford F150 entered twice today.'",
          ),
        reasoning: z.string(),
        recommendation: z
          .string()
          .describe("Actionable security operator recommendation."),
      }),
    )
    .describe(
      "New alerts to raise on this frame. Empty array if no rule triggers or if this exact rule+entity was already alerted in this mission.",
    ),
  curatedEventHint: z
    .object({
      category: z.enum(["VEHICLE", "LOITERING", "INTRUSION", "HAZARD"]),
      summary: z.string(),
    })
    .nullable()
    .describe(
      "Non-null only when a notable new event should be surfaced in the Curated Property Logs.",
    ),
});

export interface PolicyAnalysisResult {
  decision: "NORMAL" | "NOTABLE_EVENT" | "ALERT";
  reasoning: string;
  alertsToRaise: PolicyEvaluationAlert[];
  curatedEventHint: {
    category: "VEHICLE" | "LOITERING" | "INTRUSION" | "HAZARD";
    summary: string;
  } | null;
}

export async function runPolicyAnalyst(params: {
  frameNumber: number;
  sceneCaption: string;
  objects: DetectedObject[];
  telemetry: FrameTelemetryPacket;
  context: ClipContextState;
  /** Cross-patrol memory for today, already formatted (see formatDayMemoryForPrompt). */
  dayMemoryText: string;
  alreadyAlertedKeys: string[];
}): Promise<PolicyAnalysisResult> {
  const {
    frameNumber,
    sceneCaption,
    objects,
    telemetry,
    context,
    dayMemoryText,
    alreadyAlertedKeys,
  } = params;
  const zone = getZone(telemetry.zone);

  const dwellText = Object.values(context.entityDwellMap)
    .map(
      (e) =>
        `- ${e.trackId}${e.entityKey ? ` = ${entityTag(e.entityKey)} [${e.entityKey}]` : ""} ${e.category} "${e.displayLabel}" (firstSeen=${e.firstSeenSec}s, lastSeen=${e.lastSeenSec}s, dwellSeconds=${e.dwellSeconds}s, frames=${e.sightingCount}, actions=[${e.actions.join(", ")}])${e.reid?.possibleMatch && e.reid.possibleMatch.entityKey !== e.entityKey ? ` — POSSIBLY the same as ${entityTag(e.reid.possibleMatch.entityKey)} [${e.reid.possibleMatch.entityKey}] (re-ID confidence ${e.reid.possibleMatch.confidence.toFixed(2)}, below the 0.70 bar: ${e.reid.possibleMatch.reasoning})` : ""}`,
    )
    .join("\n");

  const prompt = [
    `You are Stage 2 (Security Policy Analyst) — the decision-maker of a Drone Security Analyst Agent.`,
    `You never see pixels. Decide using Stage 1's observation, telemetry, this clip's tracked subjects, TODAY'S MEMORY across all patrols, the site plan and the policy rules.`,
    ``,
    `SECURITY POLICY RULES:`,
    formatPoliciesForPrompt(),
    ``,
    `SITE PLAN (zones and their security profile):`,
    formatSitePlanForPrompt(),
    ``,
    `TELEMETRY:`,
    `- Frame #${frameNumber} | Offset: ${telemetry.offsetSec}s`,
    `- Simulated Timestamp: ${telemetry.simulatedTimestamp} (simulatedHour=${telemetry.simulatedHour})`,
    `- Zone: ${zone.id} "${zone.name}" | restricted right now: ${isWithinHours(telemetry.simulatedHour, zone.security.restrictedHours) ? "YES" : "no"} | loiter-watch: ${zone.security.loiterWatch ? "yes" : "no"}`,
    ``,
    `STAGE 1 VISUAL OBSERVATION (this frame):`,
    `- Scene Caption: ${sceneCaption}`,
    `- Subjects: ${objects.map((o) => `${o.trackId}${o.entityKey ? `=${entityTag(o.entityKey)}` : ""} ${o.label} (${o.activity}, conf=${o.confidence})`).join("; ") || "none"}`,
    ``,
    `THIS CLIP:`,
    `- Narrative: ${context.runningNarrative}`,
    `- Tracked subjects (dwell is per track, i.e. per physical subject):\n${dwellText || "(none)"}`,
    ``,
    `TODAY'S MEMORY (cross-patrol, persists until Reset or the 06:00 day rollover):`,
    dayMemoryText,
    ``,
    `ALREADY ALERTED IN THIS PATROL (DO NOT DUPLICATE):`,
    alreadyAlertedKeys.length > 0 ? alreadyAlertedKeys.join(", ") : "(None yet)",
    ``,
    `INSTRUCTIONS:`,
    `- Evaluate every applicable policy rule carefully.`,
    `- Do NOT re-raise an alert whose ruleId is listed under ALREADY ALERTED IN THIS PATROL.`,
    `- RULE_NIGHT_LOITERING: a person track's dwellSeconds >= 4 (or unmistakable pacing at a gate/fence at night) before firing CRITICAL.`,
    `- RULE_REPEAT_VEHICLE_ENTRY: a vehicle subject IN THIS FRAME whose entry in TODAY'S MEMORY shows 2+ patrols. Name the earlier time and zone.`,
    `  If a tracked vehicle is only POSSIBLY an earlier identity (confidence below 0.70), you may still raise it, but the title must say "possible repeat" and the reasoning must state the confidence.`,
    `- When today's memory adds context (e.g. a vehicle seen earlier, an alert earlier tonight), mention it in your reasoning.`,
    `- Provide clear, specific operator recommendations whenever an alert is raised.`,
  ].join("\n");

  const { output } = await generateText({
    model: getPolicyAnalystModel(),
    timeout: 25_000,
    maxRetries: 1,
    output: Output.object({ schema: PolicyAnalystSchema }),
    prompt,
  });

  return output;
}
