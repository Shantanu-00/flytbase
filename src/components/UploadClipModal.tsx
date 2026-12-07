"use client";

import { useState } from "react";
import { X } from "lucide-react";
import type { ScenarioManifest } from "@/lib/types";
import { getZone, SITE, type ZoneId } from "@/lib/site/site-plan";
import { parseScenarioManifest } from "@/lib/video/telemetry";
import { SitePlanMap } from "./SitePlanMap";

interface UploadClipModalProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (params: { videoUrl: string; manifest: ScenarioManifest }) => void;
}

const TZ_OFFSET = "+05:30";

export function UploadClipModal({ open, onClose, onSubmit }: UploadClipModalProps) {
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [zone, setZone] = useState<ZoneId>("MAIN_GATE");
  const [date, setDate] = useState("2026-12-07");
  const [time, setTime] = useState("00:01");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loadedFrom, setLoadedFrom] = useState<string | null>(null);

  if (!open) return null;

  const selected = getZone(zone);
  const restricted = selected.security.restrictedHours;

  const handleScenarioFile = async (file: File | undefined) => {
    setError(null);
    if (!file) return;
    try {
      const m = parseScenarioManifest(JSON.parse(await file.text()));
      setZone(m.zone);
      setDate(m.startTime.slice(0, 10));
      setTime(m.startTime.slice(11, 16));
      setTitle(m.title);
      setLoadedFrom(file.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read scenario file.");
    }
  };

  const handleLaunch = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!videoFile) {
      setError("Select an MP4 or WebM video file.");
      return;
    }
    try {
      const manifest = parseScenarioManifest({
        clipId: `upload-${Date.now()}`,
        title: title.trim() || `${selected.name} — ${videoFile.name}`,
        zone,
        startTime: `${date}T${time}:00${TZ_OFFSET}`,
      });
      onSubmit({ videoUrl: URL.createObjectURL(videoFile), manifest });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid scenario.");
    }
  };

  const inputCls =
    "mt-1 w-full rounded border border-[#232c3b] bg-[#0a0e14] px-2.5 py-1.5 text-slate-100";
  const fileCls = `${inputCls} file:mr-2 file:rounded file:border-0 file:bg-[#1b2433] file:px-2 file:py-1 file:text-slate-200`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded border border-[#232c3b] bg-[#11161e] p-4 shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#1c2330] pb-2.5">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
            Upload drone clip · {SITE.name}
          </h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-100" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleLaunch} className="mt-3 grid gap-4 text-xs md:grid-cols-[1.25fr_1fr]">
          <div>
            <p className="mb-1.5 text-slate-400">1. Where was the drone? Click a zone on the plan.</p>
            <div className="overflow-hidden rounded border border-[#1c2330]">
              <SitePlanMap selectedZone={zone} onSelectZone={setZone} />
            </div>
            <div className="mt-2 rounded border border-[#1c2330] bg-[#0a0e14] p-2.5">
              <div className="font-medium text-slate-100">
                {selected.name} <span className="font-mono text-[10px] text-slate-500">{selected.id}</span>
              </div>
              <p className="mt-0.5 text-[11px] text-slate-400">{selected.description}</p>
              <p className="mt-1 font-mono text-[10px] text-slate-500">
                {restricted
                  ? restricted.start === 0 && restricted.end === 24
                    ? "restricted at all hours"
                    : `restricted ${restricted.start}:00–${restricted.end}:00`
                  : "open 24h"}
                {selected.security.loiterWatch ? " · loiter-watch" : ""} · patrol alt {selected.patrolAltitudeM}m
              </p>
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <label className="block text-slate-400">2. Video file (.mp4 / .webm)</label>
              <input type="file" accept="video/mp4,video/webm" onChange={(e) => setVideoFile(e.target.files?.[0] ?? null)} className={fileCls} />
            </div>

            <div>
              <span className="block text-slate-400">3. When was it recorded? (local time {TZ_OFFSET})</span>
              <div className="grid grid-cols-2 gap-2">
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={inputCls} required />
                <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className={inputCls} required />
              </div>
            </div>

            <div>
              <label className="block text-slate-400">Patrol label (optional)</label>
              <input type="text" value={title} placeholder={`${selected.name} patrol`} onChange={(e) => setTitle(e.target.value)} className={inputCls} />
            </div>

            <div className="rounded border border-dashed border-[#232c3b] p-2.5">
              <label className="block text-slate-400">Or prefill from a scenario file (optional)</label>
              <input type="file" accept="application/json,.json" onChange={(e) => handleScenarioFile(e.target.files?.[0])} className={fileCls} />
              <pre className="mt-1.5 overflow-x-auto font-mono text-[10px] leading-relaxed text-slate-500">{`{ "clipId": "my-clip", "title": "…",
  "zone": "LOADING_DOCK",
  "startTime": "2026-12-07T23:30:00+05:30" }`}</pre>
              {loadedFrom && <p className="text-[10px] text-emerald-300">Loaded {loadedFrom}</p>}
            </div>

            {error && (
              <p className="rounded border border-red-500/40 bg-red-950/40 px-2.5 py-1.5 text-red-200">{error}</p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={onClose} className="rounded border border-[#232c3b] px-3 py-1.5 text-slate-300 hover:bg-[#141b26]">
                Cancel
              </button>
              <button type="submit" className="rounded bg-cyan-600 px-3.5 py-1.5 font-medium text-white hover:bg-cyan-500">
                Analyze clip
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
