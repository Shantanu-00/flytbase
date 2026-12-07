import { readFile } from "node:fs/promises";
import path from "node:path";
import fordLunch from "../../../public/clips/ford-lunch.scenario.json";
import fordNight from "../../../public/clips/ford-night.scenario.json";
import loitering from "../../../public/clips/midnight-loitering.scenario.json";

const DEMO_CLIPS: Record<string, string> = Object.fromEntries(
  [fordLunch, fordNight, loitering].map((s) => [s.clipId, s.video]),
);

/**
 * SAM 3.1 on Meta Model API (https://dev.meta.ai/docs/sam/overview).
 * One Responses API call with a short noun phrase ("license plate") and a clip or image;
 * the stream returns one line per frame with a box (and mask) per matched object.
 * We only use the boxes: the UI crops and magnifies that region of the original video.
 */
const SAM_URL = "https://api.meta.ai/v1/responses";
const SAM_TIMEOUT_MS = 60_000;

function samKey(): string {
  const key = process.env.SAM_API_KEY ?? process.env["MUSE_SAM_3.1"];
  if (!key) throw new Error("SAM 3.1 is not configured (set SAM_API_KEY).");
  return key;
}

export interface SamBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  c: number | null;
}

export interface SamTrackPoint extends SamBox {
  /** Source frame index (video) or 0 (image). */
  f: number;
}

export interface ZoomResult {
  mode: "video" | "image";
  target: string;
  frameId: number;
  /** Public URL of the clip (video mode) or the indexed frame data URL (image mode). */
  mediaUrl: string;
  width: number;
  height: number;
  fps: number;
  /** Seconds into the clip of the frame the operator asked about. */
  focusSec: number;
  /** Box of the best-tracked object per frame, sorted by frame. Empty = not found. */
  track: SamTrackPoint[];
  /** Other objects that matched, by id → frames seen (for "2 plates found" style notes). */
  objectCount: number;
  framesProcessed: number | null;
  durationMs: number;
}

const BOX_RE =
  /(\d+)<\|box;x1=(\d+);y1=(\d+);x2=(\d+);y2=(\d+);w=(\d+);h=(\d+)(?:;c=([\d.]+))?\|>/g;

/** Parses SAM's special-token text (one line per frame) into per-object box tracks. */
export function parseSamOutput(text: string): {
  width: number;
  height: number;
  objects: Map<number, SamTrackPoint[]>;
} {
  const objects = new Map<number, SamTrackPoint[]>();
  let width = 0;
  let height = 0;
  for (const line of text.split("\n")) {
    const frame = line.match(/^<(\d+)f>/);
    if (!frame) continue;
    const f = Number(frame[1]);
    for (const m of line.matchAll(BOX_RE)) {
      width = Number(m[6]);
      height = Number(m[7]);
      const id = Number(m[1]);
      const list = objects.get(id) ?? [];
      list.push({
        f,
        x1: Number(m[2]),
        y1: Number(m[3]),
        x2: Number(m[4]),
        y2: Number(m[5]),
        c: m[8] ? Number(m[8]) : null,
      });
      objects.set(id, list);
    }
  }
  for (const list of objects.values()) list.sort((a, b) => a.f - b.f);
  return { width, height, objects };
}

async function callSam(prompt: string, media: Record<string, string>) {
  const res = await fetch(SAM_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${samKey()}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({
      model: "sam-3.1",
      stream: true,
      metadata: { include_confidence: "true", mask_encoding: "one_bit" },
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: prompt }, media],
        },
      ],
    }),
    signal: AbortSignal.timeout(SAM_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`SAM 3.1 request failed (${res.status}): ${detail}`);
  }

  const decoder = new TextDecoder();
  let buf = "";
  let text = "";
  let framesProcessed: number | null = null;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6);
      if (data === "[DONE]") continue;
      const ev = JSON.parse(data) as {
        type: string;
        delta?: string;
        response?: { usage?: { video_frames_processed?: number } };
      };
      if (ev.type === "response.output_text.delta" && ev.delta) text += `${ev.delta}\n`;
      if (ev.type === "response.completed") {
        framesProcessed = ev.response?.usage?.video_frames_processed ?? null;
      }
    }
  }
  return { text, framesProcessed };
}

const cache = new Map<string, ZoomResult>();

/**
 * Finds `target` (e.g. "license plate") with SAM 3.1. Demo clips are segmented as the full
 * video, so the plate can be followed while the vehicle moves; uploads (whose video only
 * exists in the operator's browser) fall back to the indexed frame image.
 */
export async function zoomOnFrame(params: {
  frameId: number;
  clipId: string;
  offsetSec: number;
  thumbnailDataUrl: string;
  target: string;
  /** Public origin of this deployment; SAM fetches the clip from there when not on localhost. */
  origin: string | null;
}): Promise<ZoomResult> {
  const target = params.target.trim().toLowerCase().slice(0, 60) || "license plate";
  const videoUrl = DEMO_CLIPS[params.clipId] ?? null;
  const cacheKey = videoUrl ? `v:${videoUrl}:${target}` : `i:${params.frameId}:${target}`;
  const hit = cache.get(cacheKey);
  if (hit) return { ...hit, frameId: params.frameId, focusSec: params.offsetSec };

  const started = Date.now();
  let media: Record<string, string>;
  const publicOrigin =
    params.origin && !/localhost|127\.0\.0\.1/.test(params.origin) ? params.origin : null;
  if (videoUrl && publicOrigin) {
    media = { type: "input_video", video_url: `${publicOrigin}${videoUrl}` };
  } else if (videoUrl) {
    const bytes = await readFile(path.join(process.cwd(), "public", videoUrl.replace(/^\//, "")));
    media = { type: "input_video", video_url: `data:video/mp4;base64,${bytes.toString("base64")}` };
  } else {
    media = { type: "input_image", image_url: params.thumbnailDataUrl };
  }

  const { text, framesProcessed } = await callSam(target, media);
  const parsed = parseSamOutput(text);
  // The object followed for longest (ties → highest confidence) is the one to zoom on.
  const best = [...parsed.objects.values()].sort(
    (a, b) => b.length - a.length || (b[0]?.c ?? 0) - (a[0]?.c ?? 0),
  )[0];

  const result: ZoomResult = {
    mode: videoUrl ? "video" : "image",
    target,
    frameId: params.frameId,
    mediaUrl: videoUrl ?? params.thumbnailDataUrl,
    width: parsed.width,
    height: parsed.height,
    fps: 24,
    focusSec: params.offsetSec,
    track: best ?? [],
    objectCount: parsed.objects.size,
    framesProcessed,
    durationMs: Date.now() - started,
  };
  if (cache.size > 50) cache.clear();
  cache.set(cacheKey, result);
  return result;
}
