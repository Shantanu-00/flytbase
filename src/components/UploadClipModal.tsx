"use client";

import { useState } from "react";
import { FileJson, Upload, X } from "lucide-react";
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
    "mt-1.5 h-9 w-full rounded-md border border-[#222a36] bg-[#0b0f15] px-2.5 text-slate-100 focus:border-cyan-500/60 focus:outline-none";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-xl border border-[#1a212c] bg-[#0f141b] p-5 shadow-2xl">
        <div className="flex items-start justify-between">
          <div>
            <h3 className="text-base font-semibold text-slate-100">Upload a patrol clip</h3>
            <p className="mt-0.5 text-[13px] text-slate-500">Tell the agent where and when it was recorded at {SITE.name}.</p>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-100" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleLaunch} className="mt-4 grid gap-5 text-[13px] md:grid-cols-[1.25fr_1fr]">
          <div>
            <p className="mb-2 font-medium text-slate-300">Zone <span className="font-normal text-slate-500">· click on the plan</span></p>
            <div className="overflow-hidden rounded-lg border border-[#1a212c] p-1.5">
              <SitePlanMap selectedZone={zone} onSelectZone={setZone} />
            </div>
            <div className="mt-2 rounded-lg border border-[#1a212c] bg-[#0b0f15] p-3">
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
              <span className="block font-medium text-slate-300">Video</span>
              <label className="mt-1.5 flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-[#2a3442] bg-[#0b0f15] px-3 py-5 text-center hover:border-cyan-500/50">
                <Upload className="h-4 w-4 text-slate-500" />
                <span className="text-slate-200">{videoFile ? videoFile.name : "Choose an .mp4 or .webm"}</span>
                <span className="text-[12px] text-slate-500">
                  {videoFile ? `${(videoFile.size / 1e6).toFixed(1)} MB · click to change` : "Stays in your browser; only selected frames are sent"}
                </span>
                <input type="file" accept="video/mp4,video/webm" onChange={(e) => setVideoFile(e.target.files?.[0] ?? null)} className="sr-only" />
              </label>
            </div>

            <div>
              <span className="block font-medium text-slate-300">Recorded at <span className="font-normal text-slate-500">· local time {TZ_OFFSET}</span></span>
              <div className="grid grid-cols-2 gap-2">
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={inputCls} required />
                <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className={inputCls} required />
              </div>
            </div>

            <div>
              <label className="block font-medium text-slate-300">Label <span className="font-normal text-slate-500">· optional</span></label>
              <input type="text" value={title} placeholder={`${selected.name} patrol`} onChange={(e) => setTitle(e.target.value)} className={inputCls} />
            </div>

            <label
              className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-slate-400 hover:text-slate-200"
              title='JSON: { "clipId", "title", "zone", "startTime" }'
            >
              <FileJson className="h-3.5 w-3.5" />
              {loadedFrom ? <span className="text-emerald-300">Prefilled from {loadedFrom}</span> : "Prefill from a scenario JSON"}
              <input type="file" accept="application/json,.json" onChange={(e) => handleScenarioFile(e.target.files?.[0])} className="sr-only" />
            </label>

            {error && (
              <p className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-red-200">{error}</p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={onClose} className="h-9 rounded-md px-3.5 text-slate-300 hover:bg-[#161e29]">
                Cancel
              </button>
              <button type="submit" className="h-9 rounded-md bg-cyan-600 px-4 font-medium text-white hover:bg-cyan-500">
                Analyze clip
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
