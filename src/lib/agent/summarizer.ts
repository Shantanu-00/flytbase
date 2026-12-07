import { generateText, Output } from "ai";
import { z } from "zod";
import { getSummaryAndChatModel } from "./bedrock";

const ClipSummarySchema = z.object({
  oneSentenceSummary: z
    .string()
    .describe(
      "A single crisp, factual sentence summarizing the entire drone patrol clip.",
    ),
  curatedClosingSummary: z
    .string()
    .describe(
      "Clean operator-facing log line for this mission, e.g. '12:15 — Blue Ford F150 spotted at Garage.' or '03:00 — North Perimeter patrol complete. Everything normal.'",
    ),
  curatedCategory: z.enum([
    "VEHICLE",
    "LOITERING",
    "INTRUSION",
    "HAZARD",
    "NORMAL",
  ]),
});

export async function generateClipSummary(params: {
  title: string;
  zone: string;
  startedAtSim: string;
  runningNarrative: string;
  frameCaptions: string[];
  alertsRaised: Array<{ severity: string; title: string }>;
}): Promise<{
  oneSentenceSummary: string;
  curatedClosingSummary: string;
  curatedCategory: "VEHICLE" | "LOITERING" | "INTRUSION" | "HAZARD" | "NORMAL";
}> {
  const {
    title,
    zone,
    startedAtSim,
    runningNarrative,
    frameCaptions,
    alertsRaised,
  } = params;

  const prompt = [
    `You are Stage 3 (Clip Summarizer) for a Drone Security Analyst Agent.`,
    `Generate a concise one-sentence summary of the completed drone patrol clip and a clean Curated Property Log entry.`,
    ``,
    `MISSION DETAILS:`,
    `- Title: ${title}`,
    `- Zone: ${zone}`,
    `- Start Simulated Time: ${startedAtSim}`,
    `- Full-Clip Running Narrative: ${runningNarrative || "(No significant activity observed)"}`,
    `- Frame Captions:\n${frameCaptions.map((c, i) => `  ${i + 1}. ${c}`).join("\n") || "  (None)"}`,
    `- Alerts Raised: ${alertsRaised.length > 0 ? alertsRaised.map((a) => `[${a.severity}] ${a.title}`).join("; ") : "None"}`,
    ``,
    `RULES:`,
    `- oneSentenceSummary MUST be strictly 1 sentence covering key subject(s), activity, zone, and outcome.`,
    `- If no vehicles/people/threats were detected and alertsRaised is empty, set curatedCategory to 'NORMAL' and mention 'Everything normal' in curatedClosingSummary.`,
  ].join("\n");

  const { output } = await generateText({
    model: getSummaryAndChatModel(),
    timeout: 30_000,
    maxRetries: 1,
    output: Output.object({ schema: ClipSummarySchema }),
    prompt,
  });

  return output;
}
