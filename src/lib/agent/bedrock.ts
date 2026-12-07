import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";

const bedrock = createAmazonBedrock({
  region: process.env.AWS_REGION ?? "us-east-1",
});

export const FRAME_MODEL_ID =
  process.env.BEDROCK_FRAME_MODEL ?? "global.anthropic.claude-haiku-5-5";

export const REASONING_MODEL_ID =
  process.env.BEDROCK_REASONING_MODEL ?? "global.anthropic.claude-sonnet-5-5";

export const SUMMARY_MODEL_ID =
  process.env.BEDROCK_SUMMARY_MODEL ?? "global.anthropic.claude-sonnet-5-5";

export function getFrameObserverModel() {
  return bedrock(FRAME_MODEL_ID);
}

export function getPolicyAnalystModel() {
  return bedrock(REASONING_MODEL_ID);
}

export function getSummaryAndChatModel() {
  return bedrock(SUMMARY_MODEL_ID);
}
