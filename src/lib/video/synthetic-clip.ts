import {
  ANALYSIS_GRAY_HEIGHT,
  ANALYSIS_GRAY_WIDTH,
  THUMBNAIL_HEIGHT,
  THUMBNAIL_WIDTH,
  computeEdgeSharpness,
  computeMeanDelta,
  type SelectedFrame,
} from "./frame-selector";
import type { DemoClipSpec } from "./demo-scenarios";

/**
 * Generates an 8-second animated WebM blob + sharp 1 FPS frames in-browser
 * whenever a scenario MP4 is missing from public/clips/ (currently midnight-loitering.mp4).
 * Allows full end-to-end Bedrock VLM testing before real videos are added.
 */
export async function generateSyntheticScenarioFrames(
  kind: DemoClipSpec["scenarioKind"],
  seconds = 8,
): Promise<{
  videoBlobUrl: string;
  frames: SelectedFrame[];
}> {
  const canvas = document.createElement("canvas");
  canvas.width = THUMBNAIL_WIDTH;
  canvas.height = THUMBNAIL_HEIGHT;
  const ctx = canvas.getContext("2d");

  const grayCanvas = document.createElement("canvas");
  grayCanvas.width = ANALYSIS_GRAY_WIDTH;
  grayCanvas.height = ANALYSIS_GRAY_HEIGHT;
  const grayCtx = grayCanvas.getContext("2d", { willReadFrequently: true });

  if (!ctx || !grayCtx) {
    throw new Error("Canvas context unavailable");
  }

  const drawScene = (t: number) => {
    const hoverX = Math.sin(t * 1.4) * 4;
    const hoverY = Math.cos(t * 1.1) * 3;
    ctx.save();
    ctx.fillStyle = kind === "FORD_LUNCH" ? "#566353" : "#0b111e";
    ctx.fillRect(0, 0, THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT);

    ctx.translate(hoverX, hoverY);

    // Driveway / road surface
    ctx.fillStyle = kind === "FORD_LUNCH" ? "#8b8f94" : "#1f2937";
    ctx.fillRect(95, 0, 290, THUMBNAIL_HEIGHT);

    // Lane edge lines
    ctx.strokeStyle = kind === "FORD_LUNCH" ? "#d1d5db" : "#374151";
    ctx.lineWidth = 3;
    ctx.strokeRect(98, 2, 284, THUMBNAIL_HEIGHT - 4);

    if (kind === "FORD_LUNCH") {
      // Garage door at top
      ctx.fillStyle = "#e5e7eb";
      ctx.fillRect(130, 10, 220, 42);
      ctx.strokeStyle = "#9ca3af";
      ctx.strokeRect(130, 10, 220, 42);

      // Blue Ford F-150 pickup pulling up toward garage
      const truckY = Math.max(76, 175 - t * 14);
      drawBluePickupTruck(ctx, 200, truckY, false);
    } else if (kind === "FORD_NIGHT") {
      // Closed metal main gate
      drawMainGate(ctx, true);

      // Warm porch lamp glow
      const glow = ctx.createRadialGradient(240, 48, 8, 240, 48, 120);
      glow.addColorStop(0, "rgba(251, 191, 36, 0.35)");
      glow.addColorStop(1, "rgba(251, 191, 36, 0)");
      ctx.fillStyle = glow;
      ctx.fillRect(100, 0, 280, 160);

      // Blue Ford F-150 with headlights approaching gate
      const truckY = Math.max(88, 172 - t * 12);
      drawBluePickupTruck(ctx, 200, truckY, true);
    } else {
      // Midnight floodlight cone
      drawMainGate(ctx, true);
      const flood = ctx.createRadialGradient(240, 62, 10, 240, 62, 140);
      flood.addColorStop(0, "rgba(226, 232, 240, 0.28)");
      flood.addColorStop(1, "rgba(15, 23, 42, 0)");
      ctx.fillStyle = flood;
      ctx.fillRect(80, 0, 320, 210);

      // Person in dark hoodie pacing back and forth near main gate
      const personX = 225 + Math.sin(t * 1.1) * 32;
      const personY = 92 + Math.cos(t * 0.8) * 6;
      drawLoiteringPerson(ctx, personX, personY);
    }

    ctx.restore();
  };

  // Capture frames at 1 FPS
  const frames: SelectedFrame[] = [];
  let prevGray: Uint8Array | null = null;

  for (let sec = 0; sec < seconds; sec++) {
    drawScene(sec);
    const thumbnailDataUrl = canvas.toDataURL("image/jpeg", 0.78);
    const imageBase64 = thumbnailDataUrl.split(",")[1] ?? "";

    grayCtx.drawImage(canvas, 0, 0, ANALYSIS_GRAY_WIDTH, ANALYSIS_GRAY_HEIGHT);
    const rgba = grayCtx.getImageData(
      0,
      0,
      ANALYSIS_GRAY_WIDTH,
      ANALYSIS_GRAY_HEIGHT,
    ).data;
    const gray = new Uint8Array(ANALYSIS_GRAY_WIDTH * ANALYSIS_GRAY_HEIGHT);
    for (let i = 0; i < gray.length; i++) {
      const b = i * 4;
      gray[i] = Math.round(0.299 * rgba[b] + 0.587 * rgba[b + 1] + 0.114 * rgba[b + 2]);
    }

    const sharpnessScore = computeEdgeSharpness(
      gray,
      ANALYSIS_GRAY_WIDTH,
      ANALYSIS_GRAY_HEIGHT,
    );
    const sceneDelta = computeMeanDelta(prevGray, gray);
    prevGray = gray;

    frames.push({
      frameNumber: sec + 1,
      offsetSec: sec,
      sharpnessScore,
      sceneDelta,
      thumbnailDataUrl,
      imageBase64,
      candidatesEvaluated: 3,
    });
  }

  // Also record a playable video blob for the UI player
  let videoBlobUrl = "";
  if (typeof MediaRecorder !== "undefined" && canvas.captureStream) {
    const stream = canvas.captureStream(12);
    const chunks: BlobPart[] = [];
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };

    const stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
    });

    recorder.start();
    const totalTicks = 24;
    for (let tick = 0; tick < totalTicks; tick++) {
      drawScene((tick / totalTicks) * seconds);
      await new Promise((r) => setTimeout(r, 85));
    }
    recorder.stop();
    await stopped;
    videoBlobUrl = URL.createObjectURL(new Blob(chunks, { type: "video/webm" }));
  }

  return { videoBlobUrl, frames };
}

function drawMainGate(ctx: CanvasRenderingContext2D, closed: boolean) {
  ctx.fillStyle = "#334155";
  ctx.fillRect(95, 40, 290, 12);
  ctx.strokeStyle = "#94a3b8";
  ctx.lineWidth = 2;
  for (let x = 105; x < 380; x += 14) {
    ctx.beginPath();
    ctx.moveTo(x, 36);
    ctx.lineTo(x, 56);
    ctx.stroke();
  }
  if (closed) {
    ctx.fillStyle = "#ef4444";
    ctx.fillRect(236, 42, 8, 8);
  }
}

function drawBluePickupTruck(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  headlights: boolean,
) {
  if (headlights) {
    ctx.fillStyle = "rgba(254, 240, 138, 0.35)";
    ctx.beginPath();
    ctx.moveTo(x + 8, y);
    ctx.lineTo(x - 12, y - 48);
    ctx.lineTo(x + 30, y - 48);
    ctx.closePath();
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(x + 72, y);
    ctx.lineTo(x + 50, y - 48);
    ctx.lineTo(x + 92, y - 48);
    ctx.closePath();
    ctx.fill();
  }

  // Truck body (Blue Ford F-150 style pickup silhouette from elevated drone angle)
  ctx.fillStyle = "#1d4ed8";
  ctx.fillRect(x, y, 80, 118);
  ctx.strokeStyle = "#93c5fd";
  ctx.lineWidth = 2;
  ctx.strokeRect(x, y, 80, 118);

  // Hood + windshield + cab roof
  ctx.fillStyle = "#1e3a8a";
  ctx.fillRect(x + 6, y + 6, 68, 28);
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(x + 8, y + 34, 64, 14);
  ctx.fillStyle = "#2563eb";
  ctx.fillRect(x + 8, y + 48, 64, 24);

  // Open pickup truck bed at rear
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(x + 8, y + 76, 64, 36);
}

function drawLoiteringPerson(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
) {
  // Shadow
  ctx.fillStyle = "rgba(0,0,0,0.45)";
  ctx.beginPath();
  ctx.ellipse(x + 12, y + 20, 14, 7, 0, 0, Math.PI * 2);
  ctx.fill();

  // Dark hoodie torso + shoulders from elevated drone angle
  ctx.fillStyle = "#1e293b";
  ctx.beginPath();
  ctx.ellipse(x + 10, y + 12, 13, 8, 0, 0, Math.PI * 2);
  ctx.fill();

  // Hooded head
  ctx.fillStyle = "#334155";
  ctx.beginPath();
  ctx.arc(x + 10, y + 6, 7, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "#cbd5e1";
  ctx.lineWidth = 1.2;
  ctx.stroke();
}
