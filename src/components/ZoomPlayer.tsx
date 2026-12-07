"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Pause, Play, ScanSearch } from "lucide-react";
import type { ZoomResult } from "@/lib/vision/sam";

const ZOOM_W = 320;
const ZOOM_H = 160;
const OVERVIEW_W = 320;

/** Nearest tracked box to frame f (held for a few frames so the zoom doesn't flicker). */
function boxAt(track: ZoomResult["track"], f: number) {
  if (track.length === 0) return null;
  let lo = 0;
  let hi = track.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (track[mid].f < f) lo = mid + 1;
    else hi = mid;
  }
  const cands = [track[lo], track[lo - 1]].filter(Boolean);
  const best = cands.sort((a, b) => Math.abs(a.f - f) - Math.abs(b.f - f))[0];
  return Math.abs(best.f - f) <= 6 ? best : null;
}

/**
 * Plays the clip with SAM 3.1's tracked box: a magnified crop that follows the object, plus a
 * small overview with the box drawn on the full frame. Pixels come from the original video, so
 * the zoom is as sharp as the source allows — nothing is generated or enhanced.
 */
export function ZoomPlayer({ result }: { result: ZoomResult }) {
  const zoomRef = useRef<HTMLCanvasElement>(null);
  const overviewRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const [playing, setPlaying] = useState(true);
  const [label, setLabel] = useState("");

  const { track, fps, width, height } = result;
  const range = useMemo(
    () =>
      track.length > 0
        ? { start: Math.max(0, track[0].f / fps - 0.2), end: track[track.length - 1].f / fps + 0.2 }
        : null,
    [track, fps],
  );
  const overviewH = width > 0 ? Math.round((OVERVIEW_W * height) / width) : 180;

  useEffect(() => {
    if (!range) return;
    let raf = 0;
    let lastBox = track[0];

    const draw = (source: CanvasImageSource, f: number) => {
      const box = boxAt(track, f) ?? lastBox;
      lastBox = box;
      const bw = box.x2 - box.x1 + 1;
      const bh = box.y2 - box.y1 + 1;
      // Crop 2.4× the box (2:1 aspect), centred on it and kept inside the frame.
      let cw = Math.max(bw * 2.4, bh * 4.8, 48);
      let ch = cw / 2;
      cw = Math.min(cw, width);
      ch = Math.min(ch, height);
      const cx = Math.min(Math.max((box.x1 + box.x2) / 2 - cw / 2, 0), width - cw);
      const cy = Math.min(Math.max((box.y1 + box.y2) / 2 - ch / 2, 0), height - ch);

      const z = zoomRef.current?.getContext("2d");
      if (z) {
        z.imageSmoothingEnabled = true;
        z.imageSmoothingQuality = "high";
        z.drawImage(source, cx, cy, cw, ch, 0, 0, ZOOM_W, ZOOM_H);
        const sx = ZOOM_W / cw;
        const sy = ZOOM_H / ch;
        z.strokeStyle = "rgba(34,211,238,0.9)";
        z.lineWidth = 1.5;
        z.strokeRect((box.x1 - cx) * sx, (box.y1 - cy) * sy, bw * sx, bh * sy);
      }
      const o = overviewRef.current?.getContext("2d");
      if (o) {
        const s = OVERVIEW_W / width;
        o.drawImage(source, 0, 0, OVERVIEW_W, overviewH);
        o.strokeStyle = "rgba(248,113,113,0.95)";
        o.lineWidth = 1.5;
        o.strokeRect(cx * s, cy * s, cw * s, ch * s);
      }
      setLabel(
        `${result.mode === "video" ? `t=${(f / fps).toFixed(1)}s · ` : ""}${bw}×${bh}px box${box.c ? ` · conf ${box.c.toFixed(2)}` : ""}`,
      );
    };

    if (result.mode === "image") {
      const img = new Image();
      img.onload = () => draw(img, 0);
      img.src = result.mediaUrl;
      imageRef.current = img;
      return;
    }

    const video = videoRef.current;
    if (!video) return;
    const tick = () => {
      if (video.readyState >= 2) {
        if (video.currentTime > range.end || video.currentTime < range.start - 0.05) {
          video.currentTime = range.start;
        }
        draw(video, Math.round(video.currentTime * fps));
      }
      raf = requestAnimationFrame(tick);
    };
    const onReady = () => {
      video.currentTime = Math.max(range.start, Math.min(result.focusSec, range.end - 0.5));
      void video.play().catch(() => setPlaying(false));
    };
    video.addEventListener("loadeddata", onReady, { once: true });
    if (video.readyState >= 2) onReady();
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [range, track, fps, width, height, overviewH, result.mode, result.mediaUrl, result.focusSec]);

  if (!range) {
    return (
      <div className="rounded border border-[#1c2330] bg-[#0a0e14] p-2 text-[11px] text-slate-400">
        SAM 3.1 found no <span className="text-slate-200">{result.target}</span> in this
        {result.mode === "video" ? " clip" : " frame"}.
      </div>
    );
  }

  return (
    <div className="space-y-1.5 rounded border border-cyan-500/30 bg-[#0a0e14] p-2">
      <div className="flex items-center justify-between text-[10px]">
        <span className="inline-flex items-center gap-1 font-mono text-cyan-300">
          <ScanSearch className="h-3 w-3" /> SAM 3.1 · {result.target}
        </span>
        {result.mode === "video" && (
          <button
            type="button"
            onClick={() => {
              const v = videoRef.current;
              if (!v) return;
              if (v.paused) void v.play();
              else v.pause();
              setPlaying(!v.paused);
            }}
            className="inline-flex items-center gap-1 rounded border border-[#232c3b] px-1.5 py-0.5 text-slate-300 hover:text-white"
          >
            {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            {playing ? "pause" : "play"}
          </button>
        )}
      </div>
      <canvas
        ref={zoomRef}
        width={ZOOM_W}
        height={ZOOM_H}
        className="w-full rounded-sm border border-[#1c2330] bg-black"
      />
      <canvas
        ref={overviewRef}
        width={OVERVIEW_W}
        height={overviewH}
        className="w-full rounded-sm border border-[#1c2330] bg-black"
      />
      <div className="font-mono text-[9px] text-slate-500">
        {label} · tracked in {track.length} frame{track.length === 1 ? "" : "s"}
        {result.objectCount > 1 ? ` · ${result.objectCount} matches, showing the longest-tracked` : ""}
        {result.mode === "image" ? " · upload: zoomed on the indexed frame" : ""}
      </div>
      {result.mode === "video" && (
        <video
          ref={videoRef}
          src={result.mediaUrl}
          muted
          loop
          playsInline
          preload="auto"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          className="hidden"
        />
      )}
    </div>
  );
}
