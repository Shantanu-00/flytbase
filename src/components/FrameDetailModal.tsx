"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { formatShortSimTime } from "@/lib/video/telemetry";
import { entityTag } from "@/lib/agent/entity-tags";
import { DEFAULT_MIN_SHARPNESS_FLOOR } from "@/lib/video/frame-selector";
import { STATUS_STYLES } from "./FrameSelectionPanel";
import type {
  FrameAnalysisDTO,
  FrameDTO,
  InspectTarget,
  SelectionBucketView,
  SelectionRun,
  SystemLogDTO,
} from "./types";

interface FrameDetailModalProps {
  target: InspectTarget | null;
  frames: FrameDTO[];
  runs: SelectionRun[];
  onNavigate: (target: InspectTarget) => void;
  onClose: () => void;
}

const DECISION_STYLES: Record<string, string> = {
  NORMAL: "border-emerald-500/40 bg-emerald-950/40 text-emerald-300",
  NOTABLE_EVENT: "border-amber-500/40 bg-amber-950/40 text-amber-200",
  ALERT: "border-red-500/40 bg-red-950/40 text-red-200",
  SKIPPED: "border-zinc-700 bg-zinc-900 text-zinc-400",
};

function Section({
  step,
  title,
  meta,
  children,
}: {
  step: string;
  title: string;
  meta?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-[#1a212c] bg-[#0b0f15] p-3">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <span className="text-[13px] font-medium text-slate-200">
          <span className="mr-2 inline-flex h-4 min-w-4 items-center justify-center rounded bg-[#1a212c] px-1 font-mono text-[10px] text-slate-400">{step}</span>
          {title}
        </span>
        {meta && <span className="font-mono text-[10px] text-slate-500">{meta}</span>}
      </div>
      {children}
    </div>
  );
}

function findBucket(
  runs: SelectionRun[],
  missionId: string,
  frameNumber: number,
): SelectionBucketView | null {
  for (const run of runs) {
    if (run.missionId !== missionId) continue;
    const b = run.buckets.find((x) => x.frameNumber === frameNumber);
    if (b) return b;
  }
  return null;
}

function stepOf(steps: SystemLogDTO[], type: string) {
  return steps.find((s) => s.stepType === type);
}

function num(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

function CandidateScores({
  scores,
  winnerIndex,
  thumbs,
}: {
  scores: number[];
  winnerIndex: number;
  thumbs?: string[];
}) {
  const max = Math.max(1, ...scores);
  return (
    <div className="space-y-1">
      {scores.map((score, i) => (
        <div key={i} className="flex items-center gap-2 font-mono text-[10px]">
          {thumbs?.[i] && (
            <img
              src={thumbs[i]}
              alt=""
              className={`h-7 w-12 rounded-sm object-cover ${i === winnerIndex ? "ring-1 ring-cyan-400" : "opacity-50 grayscale"}`}
            />
          )}
          <span className="w-16 text-slate-400">cand {i + 1}</span>
          <span className="h-1.5 flex-1 rounded bg-[#141b26]">
            <span
              className={`block h-full rounded ${i === winnerIndex ? "bg-cyan-400" : "bg-slate-600"}`}
              style={{ width: `${(score / max) * 100}%` }}
            />
          </span>
          <span className={`w-28 text-right ${i === winnerIndex ? "text-cyan-300" : "text-slate-500"}`}>
            {score} {i === winnerIndex ? "· analysed" : "· not analysed"}
          </span>
        </div>
      ))}
    </div>
  );
}

function AnalysedFrameView({
  frameId,
  frames,
  runs,
  onNavigate,
}: {
  frameId: number;
  frames: FrameDTO[];
  runs: SelectionRun[];
  onNavigate: (target: InspectTarget) => void;
}) {
  const [data, setData] = useState<FrameAnalysisDTO | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    fetch(`/api/frames/${frameId}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    })
      .then(async (res) => {
        const body = await res.json();
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        if (!cancelled) setData(body as FrameAnalysisDTO);
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, [frameId]);

  const fallback = frames.find((f) => f.id === frameId) ?? null;
  const frame = data?.frame ?? fallback;

  const siblings = useMemo(
    () =>
      frame
        ? frames
            .filter((f) => f.missionId === frame.missionId)
            .sort((a, b) => a.frameNumber - b.frameNumber)
        : [],
    [frames, frame],
  );
  const pos = frame ? siblings.findIndex((f) => f.id === frame.id) : -1;

  if (!frame) {
    return (
      <p className="p-6 text-center text-xs text-slate-400">
        {error ?? "Loading frame analysis..."}
      </p>
    );
  }

  const steps = data?.steps ?? [];
  const selector = stepOf(steps, "FRAME_SELECTOR");
  const vision = stepOf(steps, "VISION_OBSERVER");
  const context = stepOf(steps, "CONTEXT");
  const identity = stepOf(steps, "IDENTITY");
  const trackDecisions =
    (identity?.metadata?.trackDecisions as
      | Array<{ trackId: string; how: string; detail: string }>
      | undefined) ?? [];
  const identityNotes =
    (identity?.metadata?.identity as
      | Array<{ trackId: string; tag: string; method: string; confidence: number; reasoning: string; candidates: string[]; retry?: number; mergedFrom?: string }>
      | undefined) ?? [];
  const policy = stepOf(steps, "POLICY_ANALYST");
  const bucket = findBucket(runs, frame.missionId, frame.frameNumber);

  const scores =
    (selector?.metadata?.candidateScores as number[] | undefined) ??
    bucket?.candidates.map((c) => c.sharpnessScore) ??
    [frame.sharpnessScore];
  const winnerIndex = Math.max(0, scores.indexOf(frame.sharpnessScore));
  const policyMeta = policy?.metadata ?? {};
  const decision = policyMeta.skipped
    ? "SKIPPED"
    : ((policyMeta.decision as string | undefined) ??
      policy?.message.match(/Decision: (\w+)/)?.[1]);
  const policyReasoning =
    (policyMeta.reasoning as string | undefined) ??
    policy?.message.replace(/^Decision: \w+ — /, "");
  const contextEntities =
    (context?.metadata?.entities as
      | Array<{ trackId?: string; entityKey?: string | null; displayLabel: string; dwellSeconds: number; sightingCount: number }>
      | undefined) ?? [];
  const t = frame.telemetry;

  return (
    <div className="grid gap-3 md:grid-cols-[1.1fr_1fr]">
      <div className="space-y-2">
        <div className="overflow-hidden rounded border border-[#1c2330] bg-black">
          <img src={frame.thumbnailDataUrl} alt={frame.sceneCaption} className="w-full object-contain" />
        </div>
        <div className="flex items-center justify-between font-mono text-[10px] text-slate-400">
          <button
            type="button"
            disabled={pos <= 0}
            onClick={() => onNavigate({ kind: "frame", frameId: siblings[pos - 1].id })}
            className="inline-flex items-center gap-1 rounded border border-[#232c3b] px-2 py-1 hover:text-white disabled:opacity-30"
          >
            <ChevronLeft className="h-3 w-3" /> prev
          </button>
          <span>
            {data?.mission?.title ?? "Patrol"} · frame {frame.frameNumber}/{siblings.length}
          </span>
          <button
            type="button"
            disabled={pos < 0 || pos >= siblings.length - 1}
            onClick={() => onNavigate({ kind: "frame", frameId: siblings[pos + 1].id })}
            className="inline-flex items-center gap-1 rounded border border-[#232c3b] px-2 py-1 hover:text-white disabled:opacity-30"
          >
            next <ChevronRight className="h-3 w-3" />
          </button>
        </div>

        <Section step="0" title="Telemetry at capture">
          <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-[10px] text-slate-400">
            <span>TIME {formatShortSimTime(frame.simulatedTimestamp)}</span>
            <span>ZONE {frame.zone}</span>
            <span>OFFSET {frame.offsetSec}s</span>
            <span>ALT {t.altitudeM}m</span>
            <span>GPS {t.lat.toFixed(5)}, {t.lng.toFixed(5)}</span>
            <span>DRONE {t.droneId}</span>
          </div>
        </Section>
      </div>

      <div className="space-y-2">
        <Section
          step="1"
          title={`Frame selection — sharpest of ${scores.length}`}
          meta={selector?.metadata?.sceneDelta !== undefined ? `scene Δ ${String(selector.metadata.sceneDelta)}` : undefined}
        >
          <CandidateScores
            scores={scores}
            winnerIndex={winnerIndex}
            thumbs={bucket?.candidates.map((c) => c.thumbnailDataUrl)}
          />
        </Section>

        <Section
          step="2"
          title="Vision Observer (Stage 1)"
          meta={num(vision?.metadata?.durationMs) ? `${num(vision?.metadata?.durationMs)} ms` : undefined}
        >
          <p className="text-[11px] text-slate-200">{frame.sceneCaption}</p>
          <div className="mt-1.5 space-y-1">
            {frame.objects.length === 0 ? (
              <span className="text-[10px] text-slate-500">No foreground objects detected.</span>
            ) : (
              frame.objects.map((o, i) => (
                <div key={i} className="rounded border border-[#1c2330] px-2 py-1 text-[10px] text-slate-300">
                  <div className="flex justify-between">
                    <span className="font-medium text-slate-100">{o.label}</span>
                    <span className="font-mono text-slate-500">
                      {o.category} · {Math.round(o.confidence * 100)}%
                    </span>
                  </div>
                  <div className="text-slate-400">
                    {o.activity}
                    {o.attributes.length > 0 && ` · ${o.attributes.join(", ")}`}
                  </div>
                  {o.appearance && <div className="text-slate-500">{o.appearance}</div>}
                  <div className="font-mono text-[9px] text-slate-600">
                    {o.trackId ? `track ${o.trackId} · ` : ""}identity {entityTag(o.entityKey)}
                    {o.plateText ? ` · plate ${o.plateText}` : ""}
                  </div>
                </div>
              ))
            )}
          </div>
        </Section>

        {identity && (
          <Section step="2b" title="Identity resolution">
            <div className="space-y-1">
              {trackDecisions.map((d) => {
                const note = identityNotes.find((n) => n.trackId === d.trackId);
                return (
                  <div key={d.trackId} className="rounded border border-[#1c2330] px-2 py-1 text-[10px] text-slate-300">
                    <div className="font-mono">
                      <span className="text-slate-100">{d.trackId}</span>{" "}
                      <span className="text-slate-500">{d.how}</span> — {d.detail}
                    </div>
                    {note && (
                      <div className="mt-0.5 text-slate-400">
                        <span className="font-mono text-fuchsia-300">{note.tag}</span>{" "}
                        <span className="font-mono text-slate-500">
                          {note.method} · {Number(note.confidence).toFixed(2)}
                          {note.candidates.length > 0 ? ` · compared with ${note.candidates.join(", ")}` : ""}
                          {Number(note.retry) > 1 ? ` · retry ${note.retry}` : ""}
                        </span>
                        {note.mergedFrom && (
                          <span className="ml-1 rounded bg-fuchsia-900/50 px-1 font-mono text-fuchsia-200">
                            {note.mergedFrom} merged into {note.tag}
                          </span>
                        )}
                        <span>
                        </span>
                        <div>{note.reasoning}</div>
                      </div>
                    )}
                  </div>
                );
              })}
              {trackDecisions.length === 0 && (
                <p className="text-[10px] text-slate-500">{identity.message}</p>
              )}
            </div>
          </Section>
        )}

        <Section step="3" title="Clip memory after this frame">
          {context?.metadata?.narrative ? (
            <p className="text-[10px] leading-relaxed text-slate-300">
              {String(context.metadata.narrative)}
            </p>
          ) : (
            <p className="text-[10px] text-slate-500">{context?.message ?? "—"}</p>
          )}
          {contextEntities.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {contextEntities.map((e) => (
                <span key={e.trackId ?? e.displayLabel} className="rounded border border-[#232c3b] px-1.5 py-px font-mono text-[9px] text-slate-400">
                  {e.trackId ? `${e.trackId}${e.entityKey ? `=${entityTag(e.entityKey)}` : ""} ` : ""}
                  {e.displayLabel} · {e.dwellSeconds}s dwell
                </span>
              ))}
            </div>
          )}
        </Section>

        <Section
          step="4"
          title="Policy Analyst (Stage 2)"
          meta={num(policyMeta.durationMs) ? `${num(policyMeta.durationMs)} ms` : undefined}
        >
          {decision ? (
            <>
              <span className={`mb-1 inline-block rounded border px-1.5 py-px font-mono text-[10px] ${DECISION_STYLES[decision] ?? DECISION_STYLES.NORMAL}`}>
                {decision === "SKIPPED" ? "skipped — no activity" : decision}
              </span>
              {decision !== "SKIPPED" && (
                <p className="text-[10px] leading-relaxed text-slate-300">{policyReasoning}</p>
              )}
            </>
          ) : (
            <p className="text-[10px] text-slate-500">{data ? "No policy step recorded." : "Loading..."}</p>
          )}
        </Section>

        <Section step="5" title="Outcome">
          {(data?.alerts.length ?? 0) === 0 && (data?.curatedLogs.length ?? 0) === 0 ? (
            <p className="text-[10px] text-slate-500">
              Indexed as frame #{frame.id}. No alert or curated log entry came from this frame.
            </p>
          ) : (
            <div className="space-y-1">
              {data?.alerts.map((a) => (
                <div key={a.id} className="rounded border border-red-500/40 bg-red-950/30 px-2 py-1 text-[10px] text-red-100">
                  <span className="font-mono">[{a.severity}] {a.ruleId}</span> — {a.title}
                  <div className="text-red-200/80">→ {a.recommendation}</div>
                </div>
              ))}
              {data?.curatedLogs.map((c) => (
                <div key={c.id} className="rounded border border-[#232c3b] px-2 py-1 text-[10px] text-slate-300">
                  <span className="font-mono text-slate-500">[{c.category}]</span> {c.summary}
                </div>
              ))}
            </div>
          )}
        </Section>
        {error && <p className="text-[10px] text-red-300">Could not load full trail: {error}</p>}
      </div>
    </div>
  );
}

function CandidateView({
  target,
  runs,
  onNavigate,
}: {
  target: Extract<InspectTarget, { kind: "candidate" }>;
  runs: SelectionRun[];
  onNavigate: (target: InspectTarget) => void;
}) {
  const run = runs.find((r) => r.runKey === target.runKey);
  const bucket = run?.buckets.find((b) => b.offsetSec === target.offsetSec);
  const cand = bucket?.candidates[target.candidateIndex];
  if (!run || !bucket || !cand) {
    return <p className="p-6 text-center text-xs text-slate-400">Candidate no longer available.</p>;
  }

  const best = bucket.bestIndex !== null ? bucket.candidates[bucket.bestIndex] : null;
  const isBest = bucket.bestIndex === target.candidateIndex;
  let verdict: string;
  if (bucket.outcome === "DROPPED_BLUR") {
    verdict = `The whole second was dropped: its sharpest candidate scored ${best?.sharpnessScore}, below the blur floor of ${DEFAULT_MIN_SHARPNESS_FLOOR}. Nothing from t=${bucket.offsetSec}s was sent to the vision model.`;
  } else if (bucket.outcome === "SKIPPED_STATIC") {
    verdict = `The second was skipped as static: it differed from the last analysed frame by only Δ${bucket.sceneDelta}. ${bucket.reason}`;
  } else if (bucket.outcome === null) {
    verdict = "Candidates for this second are still being sampled.";
  } else if (isBest) {
    verdict =
      bucket.status === "FAILED"
        ? `This was the winning candidate, but analysis failed: ${bucket.error ?? "unknown error"}.`
        : `This is the winning candidate for t=${bucket.offsetSec}s. Its analysis status is "${STATUS_STYLES[bucket.status].label}".`;
  } else {
    verdict = `Not analysed: it lost to candidate ${(bucket.bestIndex ?? 0) + 1} (sharpness ${cand.sharpnessScore} vs ${best?.sharpnessScore}). Only the sharpest of the ${bucket.candidates.length} candidates in each second is sent to the vision model.`;
  }

  return (
    <div className="grid gap-3 md:grid-cols-[1.1fr_1fr]">
      <div className="overflow-hidden rounded border border-[#1c2330] bg-black">
        <img src={cand.thumbnailDataUrl} alt="" className="w-full object-contain" />
      </div>
      <div className="space-y-2">
        <Section step="1" title={`Candidate ${target.candidateIndex + 1} of ${bucket.candidates.length} · t=${cand.offsetSecExact}s`}>
          <CandidateScores
            scores={bucket.candidates.map((c) => c.sharpnessScore)}
            winnerIndex={bucket.outcome === "SELECTED" ? (bucket.bestIndex ?? -1) : -1}
            thumbs={bucket.candidates.map((c) => c.thumbnailDataUrl)}
          />
        </Section>
        <div className={`rounded border px-2.5 py-2 text-[11px] ${STATUS_STYLES[isBest && bucket.outcome === "SELECTED" ? bucket.status : "NOT_ANALYZED"].pill}`}>
          {verdict}
        </div>
        {bucket.frameId !== null && (
          <button
            type="button"
            onClick={() => onNavigate({ kind: "frame", frameId: bucket.frameId as number })}
            className="w-full rounded border border-cyan-500/40 bg-cyan-950/30 px-2 py-1.5 text-[11px] text-cyan-200 hover:bg-cyan-950/60"
          >
            Open the analysed frame for t={bucket.offsetSec}s →
          </button>
        )}
        <p className="font-mono text-[10px] text-slate-500">{run.label}</p>
      </div>
    </div>
  );
}

export function FrameDetailModal({ target, frames, runs, onNavigate, onClose }: FrameDetailModalProps) {
  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [target, onClose]);

  if (!target) return null;
  const shown = target.kind === "frame" ? frames.find((f) => f.id === target.frameId) : null;
  const heading =
    target.kind === "frame"
      ? `Frame #${target.frameId}${shown ? ` · ${formatShortSimTime(shown.simulatedTimestamp)} · ${shown.telemetry.zoneName}` : ""}`
      : `Candidate frame at ${target.offsetSec}s`;
  const subheading =
    target.kind === "frame"
      ? "How the agent analysed this frame, step by step"
      : "Sampled but not sent to the vision model";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" onClick={onClose}>
      <div
        className="max-h-[92vh] w-full max-w-5xl overflow-y-auto rounded-xl border border-[#1a212c] bg-[#0f141b] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-start justify-between">
          <div>
            <div className="text-base font-semibold text-slate-100">{heading}</div>
            <div className="mt-0.5 text-[13px] text-slate-500">{subheading}</div>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-100" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>
        {target.kind === "frame" ? (
          <AnalysedFrameView frameId={target.frameId} frames={frames} runs={runs} onNavigate={onNavigate} />
        ) : (
          <CandidateView target={target} runs={runs} onNavigate={onNavigate} />
        )}
      </div>
    </div>
  );
}
