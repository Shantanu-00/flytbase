"use client";

import { Layers } from "lucide-react";
import type {
  FrameAnalysisStatus,
  InspectTarget,
  SelectionBucketView,
  SelectionRun,
} from "./types";

export const STATUS_STYLES: Record<
  FrameAnalysisStatus,
  { label: string; pill: string; ring: string }
> = {
  SAMPLING: {
    label: "sampling",
    pill: "border-sky-500/40 bg-sky-950/40 text-sky-300",
    ring: "ring-sky-400/70",
  },
  QUEUED: {
    label: "queued",
    pill: "border-slate-600 bg-slate-900 text-slate-300",
    ring: "ring-slate-400/70",
  },
  ANALYZING: {
    label: "analysing",
    pill: "animate-pulse border-cyan-400/60 bg-cyan-950/50 text-cyan-200",
    ring: "ring-cyan-400",
  },
  ANALYZED: {
    label: "analysed",
    pill: "border-emerald-500/40 bg-emerald-950/40 text-emerald-300",
    ring: "ring-emerald-400",
  },
  FAILED: {
    label: "failed",
    pill: "border-red-500/40 bg-red-950/40 text-red-300",
    ring: "ring-red-400",
  },
  NOT_ANALYZED: {
    label: "not analysed",
    pill: "border-zinc-700 bg-zinc-900 text-zinc-400",
    ring: "ring-zinc-500",
  },
};

const OUTCOME_SHORT: Record<string, string> = {
  DROPPED_BLUR: "blurred",
  SKIPPED_STATIC: "static",
  NO_CANDIDATES: "no frames",
};

function runCounts(run: SelectionRun) {
  const candidates = run.buckets.reduce((n, b) => n + b.candidates.length, 0);
  const by = (s: FrameAnalysisStatus) =>
    run.buckets.filter((b) => b.status === s).length;
  return {
    seconds: run.buckets.length,
    candidates,
    analysed: by("ANALYZED"),
    pending: by("QUEUED") + by("ANALYZING") + by("SAMPLING"),
    notAnalysed: by("NOT_ANALYZED"),
    // Every losing candidate in a selected second, plus every candidate of a rejected second.
    rejectedCandidates: run.buckets.reduce(
      (n, b) =>
        b.outcome === null
          ? n
          : n + b.candidates.length - (b.outcome === "SELECTED" ? 1 : 0),
      0,
    ),
    failed: by("FAILED"),
  };
}

function BucketCard({
  run,
  bucket,
  onInspect,
}: {
  run: SelectionRun;
  bucket: SelectionBucketView;
  onInspect: (target: InspectTarget) => void;
}) {
  const style = STATUS_STYLES[bucket.status];
  const maxScore = Math.max(1, ...bucket.candidates.map((c) => c.sharpnessScore));

  return (
    <div className="w-[13.5rem] shrink-0 rounded border border-[#1c2330] bg-[#0a0e14] p-1.5">
      <div className="mb-1 flex items-center justify-between font-mono text-[10px]">
        <span className="text-slate-300">t={bucket.offsetSec}s</span>
        <span className={`rounded border px-1.5 py-px ${style.pill}`}>
          {style.label}
          {bucket.status === "NOT_ANALYZED" && bucket.outcome
            ? ` · ${OUTCOME_SHORT[bucket.outcome] ?? ""}`
            : ""}
        </span>
      </div>

      <div className="grid grid-cols-3 gap-1">
        {[0, 1, 2].map((slot) => {
          const cand = bucket.candidates[slot];
          if (!cand) {
            return (
              <div
                key={slot}
                className="aspect-video animate-pulse rounded-sm bg-[#141b26]"
              />
            );
          }
          const isWinner =
            bucket.outcome === "SELECTED" && bucket.bestIndex === slot;
          const opensFrame = isWinner && bucket.frameId !== null;
          return (
            <button
              key={slot}
              type="button"
              title={
                isWinner
                  ? `Winner · sharpness ${cand.sharpnessScore} · sent to VLM`
                  : `Candidate @${cand.offsetSecExact}s · sharpness ${cand.sharpnessScore} · not analysed`
              }
              onClick={() =>
                onInspect(
                  opensFrame
                    ? { kind: "frame", frameId: bucket.frameId as number }
                    : {
                        kind: "candidate",
                        runKey: run.runKey,
                        offsetSec: bucket.offsetSec,
                        candidateIndex: slot,
                      },
                )
              }
              className={`relative overflow-hidden rounded-sm text-left ${
                isWinner ? `ring-2 ${style.ring}` : "opacity-45 grayscale hover:opacity-80"
              }`}
            >
              <img
                src={cand.thumbnailDataUrl}
                alt={`t=${cand.offsetSecExact}s`}
                className="aspect-video w-full object-cover"
              />
              <span className="absolute inset-x-0 bottom-0 h-0.5 bg-black/60">
                <span
                  className={`block h-full ${isWinner ? "bg-cyan-400" : "bg-slate-400"}`}
                  style={{ width: `${(cand.sharpnessScore / maxScore) * 100}%` }}
                />
              </span>
            </button>
          );
        })}
      </div>

      <div className="mt-1 flex justify-between font-mono text-[9px] text-slate-500">
        {bucket.candidates.map((c) => (
          <span
            key={c.candidateIndex}
            className={
              bucket.outcome === "SELECTED" && bucket.bestIndex === c.candidateIndex
                ? "text-cyan-300"
                : ""
            }
          >
            {c.sharpnessScore}
          </span>
        ))}
      </div>
    </div>
  );
}

export function FrameSelectionPanel({
  runs,
  onInspect,
}: {
  runs: SelectionRun[];
  onInspect: (target: InspectTarget) => void;
}) {
  return (
    <section className="rounded border border-[#1c2330] bg-[#11161e] p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
          <Layers className="h-3.5 w-3.5 text-slate-400" />
          Frame selection
        </div>
        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
          {(
            ["ANALYZED", "ANALYZING", "QUEUED", "NOT_ANALYZED", "FAILED"] as const
          ).map((s) => (
            <span key={s} className={`rounded border px-1.5 py-px ${STATUS_STYLES[s].pill}`}>
              {STATUS_STYLES[s].label}
            </span>
          ))}
        </div>
      </div>

      {runs.length === 0 ? (
        <p className="py-4 text-center text-xs text-slate-500">
          Run a scenario to watch 3 candidates per second being sampled, scored for sharpness,
          and the winner sent to the vision model.
        </p>
      ) : (
        <div className="space-y-3">
          {runs.map((run) => {
            const c = runCounts(run);
            return (
              <div key={run.runKey}>
                <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-200">{run.label}</span>
                  <span className="font-mono text-[10px] text-slate-500">
                    {c.seconds}s · {c.candidates} candidates ·{" "}
                    <span className="text-emerald-300">{c.analysed} analysed</span>
                    {c.pending > 0 && <span className="text-cyan-300"> · {c.pending} pending</span>}
                    {" · "}
                    <span className="text-zinc-400">
                      {c.rejectedCandidates} candidates not analysed
                    </span>
                    {c.failed > 0 && <span className="text-red-300"> · {c.failed} failed</span>}
                  </span>
                </div>
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {run.buckets.map((b) => (
                    <BucketCard key={b.offsetSec} run={run} bucket={b} onInspect={onInspect} />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
