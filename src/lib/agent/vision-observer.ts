import { generateText, Output } from "ai";
import { z } from "zod";
import { getFrameObserverModel } from "./bedrock";
import type { ObservedObject } from "./identity";
import { dayPart, getZone } from "@/lib/site/site-plan";
import { formatShortSimTime } from "@/lib/video/telemetry";
import type { ClipContextState, FrameTelemetryPacket } from "@/lib/types";

const VisionObserverSchema = z.object({
  sceneCaption: z
    .string()
    .describe("Concise 1-sentence factual description of what is visible in the CURRENT frame."),
  hasActivity: z
    .boolean()
    .describe("True if any person, vehicle, animal, package, or unusual safety/security event is visible."),
  objects: z
    .array(
      z.object({
        trackRef: z
          .string()
          .describe('Id of the ACTIVE TRACK this is (e.g. "T1") if it is the same subject as before, otherwise "new".'),
        category: z.enum(["vehicle", "person", "animal", "package", "other"]),
        label: z
          .string()
          .describe("WHAT it is, never what it is doing: 'Blue Ford F-150 pickup', 'Person in dark hoodie'."),
        appearance: z
          .string()
          .describe("Stable visual description for re-identification: colour, make/model, body type, distinctive marks; for people clothing, build, carried items. No pose, no location."),
        plateText: z
          .string()
          .nullable()
          .describe("Licence plate text ONLY if every character is legible, else null."),
        attributes: z.array(z.string()).describe("Other visual traits."),
        confidence: z.number().min(0).max(1),
        activity: z
          .string()
          .describe("Current action: entering, parked, approaching, leaving, pacing, loitering, walking, standing."),
      }),
    )
    .describe("All foreground subjects visible in the CURRENT frame."),
  updatedNarrative: z
    .string()
    .describe("Updated 2-4 sentence running summary of the ENTIRE clip from 0s up to this frame, referring to subjects by track id."),
});

export interface VisionObservationResult {
  sceneCaption: string;
  hasActivity: boolean;
  objects: ObservedObject[];
  updatedNarrative: string;
}

export async function runVisionObserver(params: {
  imageBase64: string;
  /** The previous analysed frame of this clip, so the model can tell "same subject" visually. */
  previousImageBase64: string | null;
  frameNumber: number;
  telemetry: FrameTelemetryPacket;
  context: ClipContextState;
}): Promise<VisionObservationResult> {
  const { imageBase64, previousImageBase64, frameNumber, telemetry, context } = params;
  const zone = getZone(telemetry.zone);

  const trackTable = Object.values(context.entityDwellMap)
    .map(
      (t) =>
        `- ${t.trackId} ${t.category} "${t.displayLabel}" — ${t.appearance}${t.plateText ? `; plate ${t.plateText}` : ""} | first ${t.firstSeenSec}s, last seen ${t.lastSeenSec}s (${telemetry.offsetSec - t.lastSeenSec}s ago), dwell ${t.dwellSeconds}s, actions [${t.actions.join(", ")}]`,
    )
    .join("\n");

  const recentText = context.recentFrames
    .map((f) => `Frame #${f.frameNumber} (${f.offsetSec}s): ${f.sceneCaption} | ${f.objectLabels.join(", ") || "no subjects"}`)
    .join("\n");

  const promptText = [
    `You are Stage 1 (Vision Observer) of a Docked Drone Security Analyst Agent.`,
    previousImageBase64
      ? `You get TWO images: first the PREVIOUS analysed frame of this clip (~1s earlier), then the CURRENT frame. Describe only the CURRENT frame; use the previous one to judge which subjects are the same.`
      : `You get ONE image: the first analysed frame of this clip.`,
    ``,
    `DRONE-REPORTED CONTEXT (from telemetry — NOT visual evidence):`,
    `- Frame #${frameNumber}, ${telemetry.offsetSec}s into the clip`,
    `- Local time: ${formatShortSimTime(telemetry.simulatedTimestamp)} (${dayPart(telemetry.simulatedHour)}) — expect matching lighting`,
    `- Drone reports it is over: ${zone.name} — typically contains: ${zone.description}`,
    `- Camera: ~${telemetry.altitudeM}m altitude, oblique downward view`,
    `Use this only to interpret what you see. Never state a zone, site name or object that is not visible in the image.`,
    ``,
    `ACTIVE TRACKS IN THIS CLIP (subjects already being followed):`,
    trackTable || "(none yet)",
    ``,
    `CLIP SO FAR: ${context.runningNarrative || "(clip just started)"}`,
    `LAST FRAMES:\n${recentText || "(none yet)"}`,
    ``,
    `INSTRUCTIONS:`,
    `1. Describe the CURRENT frame in 1 factual sentence.`,
    `2. List foreground subjects only (vehicles, people, animals, packages, hazards) — not empty gates, walls or pavement.`,
    `3. IDENTITY: for each subject, set trackRef to the active track it is the same as. The same person/vehicle keeps its track even if pose, position, wording or lighting changes between frames. Use "new" ONLY for a subject that was not there before.`,
    `4. label = what it is (keep it consistent with the track's label); activity = what it is doing now; appearance = stable traits only.`,
    `5. hasActivity=true only when a foreground subject or hazard is present.`,
    `6. updatedNarrative: the whole clip 0s→${telemetry.offsetSec}s in 2-4 sentences, naming subjects by track id (e.g. "T1, a person in a dark hoodie, …").`,
  ].join("\n");

  const content: Array<
    { type: "text"; text: string } | { type: "file"; mediaType: "image/jpeg"; data: string }
  > = [{ type: "text", text: promptText }];
  if (previousImageBase64) {
    content.push({ type: "text", text: "PREVIOUS frame:" });
    content.push({ type: "file", mediaType: "image/jpeg", data: previousImageBase64 });
    content.push({ type: "text", text: "CURRENT frame:" });
  }
  content.push({ type: "file", mediaType: "image/jpeg", data: imageBase64 });

  const { output } = await generateText({
    model: getFrameObserverModel(),
    timeout: 25_000,
    maxRetries: 1,
    output: Output.object({ schema: VisionObserverSchema }),
    messages: [{ role: "user", content }],
  });

  return {
    sceneCaption: output.sceneCaption,
    hasActivity: output.hasActivity || output.objects.length > 0,
    objects: output.objects,
    updatedNarrative: output.updatedNarrative,
  };
}
