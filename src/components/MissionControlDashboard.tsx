"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Play,
  RotateCcw,
  ShieldAlert,
  Truck,
  Upload,
  UserCheck,
  X,
} from "lucide-react";
import { createEmptyClipContext } from "@/lib/agent/context";
import type {
  ClipContextState,
  FrameTelemetryPacket,
  ScenarioManifest,
} from "@/lib/types";
import {
  checkAssetExists,
  DEMO_SCENARIOS,
  fetchManifest,
  type DemoClipSpec,
} from "@/lib/video/demo-scenarios";
import {
  extractSharpKeyframesFromVideo,
  type SelectedFrame,
} from "@/lib/video/frame-selector";
import { generateSyntheticScenarioFrames } from "@/lib/video/synthetic-clip";
import {
  formatShortSimTime,
  DEFAULT_DRONE_ID,
  resolveTelemetryPacket,
} from "@/lib/video/telemetry";
import { FrameDetailModal } from "./FrameDetailModal";
import { FrameSelectionPanel } from "./FrameSelectionPanel";
import { SitePlanMap } from "./SitePlanMap";
import { DayMemoryPanel } from "./DayMemoryPanel";
import { entityTag } from "@/lib/agent/entity-tags";
import { SITE } from "@/lib/site/site-plan";
import { SideChatPanel } from "./SideChatPanel";
import { UploadClipModal } from "./UploadClipModal";
import type {
  AlertDTO,
  CuratedLogDTO,
  EntitySightingDTO,
  FrameDTO,
  InspectTarget,
  MissionDTO,
  SelectionBucketView,
  SelectionRun,
  SystemLogDTO,
} from "./types";

type ActiveTab = "curated" | "alerts" | "system";

interface ScenarioProgress {
  title: string;
  clipIndex: number;
  clipCount: number;
  clipLabel: string;
}

/** Fails fast instead of letting one hung request freeze the run (and the browser's connection pool). */
function fetchWithTimeout(
  input: string,
  init: RequestInit & { timeoutMs: number },
): Promise<Response> {
  const { timeoutMs, signal, ...rest } = init;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return fetch(input, {
    ...rest,
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  }).catch((err: unknown) => {
    if (timeoutSignal.aborted && !signal?.aborted) {
      throw new Error(
        `Request to ${input} timed out after ${Math.round(timeoutMs / 1000)}s`,
      );
    }
    throw err;
  });
}

/** Errors that mean "stop the whole run", as opposed to one bad frame. */
const FATAL_FRAME_STATUSES = new Set([404, 409, 413, 429]);

const STEP_BADGE_COLORS: Record<string, string> = {
  FRAME_SELECTOR: "text-sky-300 border-sky-500/30 bg-sky-950/30",
  TELEMETRY: "text-indigo-300 border-indigo-500/30 bg-indigo-950/30",
  CONTEXT: "text-purple-300 border-purple-500/30 bg-purple-950/30",
  VISION_OBSERVER: "text-cyan-300 border-cyan-500/30 bg-cyan-950/30",
  IDENTITY: "text-fuchsia-300 border-fuchsia-500/30 bg-fuchsia-950/30",
  POLICY_ANALYST: "text-amber-300 border-amber-500/30 bg-amber-950/30",
  SUMMARIZER: "text-emerald-300 border-emerald-500/30 bg-emerald-950/30",
  DB_INDEX: "text-slate-300 border-slate-700 bg-slate-900",
};

const SEVERITY_STYLES: Record<string, string> = {
  CRITICAL: "border-red-500/40 bg-red-950/35 text-red-100",
  HIGH: "border-orange-500/40 bg-orange-950/30 text-orange-100",
  MEDIUM: "border-amber-500/40 bg-amber-950/25 text-amber-100",
  INFO: "border-cyan-500/30 bg-cyan-950/20 text-cyan-100",
};

export function MissionControlDashboard() {
  const [missions, setMissions] = useState<MissionDTO[]>([]);
  const [frames, setFrames] = useState<FrameDTO[]>([]);
  const [alerts, setAlerts] = useState<AlertDTO[]>([]);
  const [curatedLogs, setCuratedLogs] = useState<CuratedLogDTO[]>([]);
  const [systemLogs, setSystemLogs] = useState<SystemLogDTO[]>([]);
  const [entitySightings, setEntitySightings] = useState<EntitySightingDTO[]>(
    [],
  );

  const [activeTab, setActiveTab] = useState<ActiveTab>("curated");
  const [pipelineState, setPipelineState] = useState<
    "IDLE" | "EXTRACTING" | "ANALYZING" | "COMPLETED" | "ERROR"
  >("IDLE");
  const [statusMessage, setStatusMessage] = useState("Ready");
  const [activeVideoUrl, setActiveVideoUrl] = useState<string | null>(null);
  const [videoSourceMode, setVideoSourceMode] = useState<
    "REAL_MP4" | "SYNTHETIC_PREVIEW" | "CUSTOM_UPLOAD" | null
  >(null);
  const [liveTelemetry, setLiveTelemetry] =
    useState<FrameTelemetryPacket | null>(null);
  const [liveClipContext, setLiveClipContext] = useState<ClipContextState>(
    createEmptyClipContext(),
  );
  const [latestSummary, setLatestSummary] = useState<string | null>(null);
  const [activeFramePreview, setActiveFramePreview] = useState<string | null>(
    null,
  );

  const [filterFrameIds, setFilterFrameIds] = useState<number[] | null>(null);
  const [filterBanner, setFilterBanner] = useState<string | null>(null);
  const [activeSearchQuery, setActiveSearchQuery] = useState("");
  const [inspectTarget, setInspectTarget] = useState<InspectTarget | null>(null);
  const [selectionRuns, setSelectionRuns] = useState<SelectionRun[]>([]);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [pipelineNotice, setPipelineNotice] = useState<{
    message: string;
    isRateLimit: boolean;
  } | null>(null);

  const [scenarioProgress, setScenarioProgress] =
    useState<ScenarioProgress | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const sysLogEndRef = useRef<HTMLDivElement | null>(null);

  const parseApiError = async (
    res: Response,
    fallback: string,
  ): Promise<{ message: string; isRateLimit: boolean }> => {
    const isRateLimit = res.status === 429;
    try {
      const text = await res.text();
      if (!text.trim()) {
        return { message: `${fallback} (HTTP ${res.status})`, isRateLimit };
      }
      const parsed = JSON.parse(text) as { error?: string; code?: string };
      return {
        message: parsed.error?.trim() || text.trim(),
        isRateLimit: isRateLimit || parsed.code === "RATE_LIMIT_EXCEEDED",
      };
    } catch {
      return { message: `${fallback} (HTTP ${res.status})`, isRateLimit };
    }
  };

  const hydrateGenerationRef = useRef(0);
  const hydrateFromDb = useCallback(async () => {
    // A Reset bumps the generation, so a load that started before it can't restore old data.
    const generation = ++hydrateGenerationRef.current;
    try {
      const [logsRes, framesRes, alertsRes] = await Promise.all([
        fetchWithTimeout("/api/logs", { cache: "no-store", timeoutMs: 20_000 }),
        fetchWithTimeout("/api/frames", { cache: "no-store", timeoutMs: 20_000 }),
        fetchWithTimeout("/api/alerts", { cache: "no-store", timeoutMs: 20_000 }),
      ]);

      if (generation !== hydrateGenerationRef.current) return;
      if (logsRes.ok) {
        const data = await logsRes.json();
        setMissions(data.missions ?? []);
        setCuratedLogs(data.curatedLogs ?? []);
        setSystemLogs(data.systemLogs ?? []);
        setEntitySightings(data.entitySightings ?? []);
        const lastCompleted = [...(data.missions ?? [])]
          .reverse()
          .find((m: MissionDTO) => m.oneSentenceSummary);
        if (lastCompleted?.oneSentenceSummary) {
          setLatestSummary(lastCompleted.oneSentenceSummary);
        }
      }
      if (framesRes.ok) {
        const fData = await framesRes.json();
        setFrames(fData.frames ?? []);
      }
      if (alertsRes.ok) {
        const aData = await alertsRes.json();
        setAlerts(aData.alerts ?? []);
      }
    } catch {
      // Ignore transient initial load failure
    }
  }, []);

  useEffect(() => {
    hydrateFromDb();
  }, [hydrateFromDb]);

  useEffect(() => {
    if (activeTab === "system" && sysLogEndRef.current) {
      sysLogEndRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [systemLogs.length, activeTab]);

  const patchRun = useCallback(
    (runKey: string, update: (run: SelectionRun) => SelectionRun) => {
      setSelectionRuns((prev) =>
        prev.map((r) => (r.runKey === runKey ? update(r) : r)),
      );
    },
    [],
  );

  const patchBucket = useCallback(
    (
      runKey: string,
      match: (b: SelectionBucketView) => boolean,
      patch: Partial<SelectionBucketView>,
    ) => {
      patchRun(runKey, (r) => ({
        ...r,
        buckets: r.buckets.map((b) => (match(b) ? { ...b, ...patch } : b)),
      }));
    },
    [patchRun],
  );

  const appendSystemLog = useCallback((log: SystemLogDTO) => {
    setSystemLogs((prev) => [...prev.slice(-240), log]);
  }, []);

  const runSingleClip = useCallback(
    async (params: {
      manifest: ScenarioManifest;
      videoUrl: string;
      sourceMode: "REAL_MP4" | "SYNTHETIC_PREVIEW" | "CUSTOM_UPLOAD";
      scenarioKind?: DemoClipSpec["scenarioKind"];
      signal: AbortSignal;
    }) => {
      const { manifest, videoUrl, sourceMode, scenarioKind, signal } = params;

      setPipelineState("EXTRACTING");
      setActiveVideoUrl(videoUrl);
      setVideoSourceMode(sourceMode);
      setLiveClipContext(createEmptyClipContext());
      setLiveTelemetry(resolveTelemetryPacket(manifest, 0));
      setActiveFramePreview(null);
      setStatusMessage(`Extracting frames from ${manifest.clipId}...`);

      const runKey = `${manifest.clipId}-${Date.now()}`;
      setSelectionRuns((prev) => [
        {
          runKey,
          clipId: manifest.clipId,
          label: manifest.title,
          missionId: null,
          buckets: [],
        },
        ...prev,
      ]);

      let selectedFrames: SelectedFrame[] = [];
      let selectorLogs: Array<{
        offsetSec: number;
        accepted: boolean;
        reason: string;
      }> = [];

      if (sourceMode === "SYNTHETIC_PREVIEW" && scenarioKind) {
        const generated = await generateSyntheticScenarioFrames(scenarioKind, 8);
        selectedFrames = generated.frames;
        if (generated.videoBlobUrl) {
          setActiveVideoUrl(generated.videoBlobUrl);
        }
        selectorLogs = generated.frames.map((f) => ({
          offsetSec: f.offsetSec,
          accepted: true,
          reason: `Synthetic frame #${f.frameNumber} (sharpness=${f.sharpnessScore})`,
        }));
        patchRun(runKey, (r) => ({
          ...r,
          buckets: generated.frames.map((f) => ({
            offsetSec: f.offsetSec,
            candidates: [
              {
                candidateIndex: 0,
                offsetSecExact: f.offsetSec,
                sharpnessScore: f.sharpnessScore,
                thumbnailDataUrl: f.thumbnailDataUrl,
              },
            ],
            bestIndex: 0,
            outcome: "SELECTED",
            sceneDelta: f.sceneDelta,
            reason: "Synthetic preview frame (single candidate)",
            frameNumber: f.frameNumber,
            status: "QUEUED",
            frameId: null,
          })),
        }));
      } else {
        const extracted = await extractSharpKeyframesFromVideo(videoUrl, {
          maxSeconds: 25,
          retainStaticFrames: true,
          onProgress: (cur, total) =>
            setStatusMessage(`Extracting frames ${cur}/${total}s (${manifest.clipId})`),
          onCandidate: (offsetSec, candidate) =>
            patchRun(runKey, (r) => {
              const existing = r.buckets.find((b) => b.offsetSec === offsetSec);
              if (existing) {
                return {
                  ...r,
                  buckets: r.buckets.map((b) =>
                    b.offsetSec === offsetSec
                      ? { ...b, candidates: [...b.candidates, candidate] }
                      : b,
                  ),
                };
              }
              return {
                ...r,
                buckets: [
                  ...r.buckets,
                  {
                    offsetSec,
                    candidates: [candidate],
                    bestIndex: null,
                    outcome: null,
                    sceneDelta: 0,
                    reason: "Sampling candidates",
                    frameNumber: null,
                    status: "SAMPLING",
                    frameId: null,
                  },
                ],
              };
            }),
          onBucket: (bucket) =>
            patchBucket(runKey, (b) => b.offsetSec === bucket.offsetSec, {
              ...bucket,
              status: bucket.outcome === "SELECTED" ? "QUEUED" : "NOT_ANALYZED",
            }),
        });
        selectedFrames = extracted.frames;
        selectorLogs = extracted.logs;
      }

      if (signal.aborted) return;
      if (selectedFrames.length === 0) {
        throw new Error(
          `No usable frames could be extracted from ${manifest.clipId} (all candidates were blurred or the video failed to decode).`,
        );
      }

      const startRes = await fetchWithTimeout("/api/missions/start", {
        timeoutMs: 20_000,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clipId: manifest.clipId,
          title: manifest.title,
          droneId: manifest.droneId ?? DEFAULT_DRONE_ID,
          zone: manifest.zone,
          startedAtSim: manifest.startTime,
        }),
        signal,
      });

      if (!startRes.ok) {
        const parsedErr = await parseApiError(
          startRes,
          "Could not start patrol mission",
        );
        const err = new Error(parsedErr.message) as Error & {
          isRateLimit?: boolean;
        };
        err.isRateLimit = parsedErr.isRateLimit;
        throw err;
      }

      const startData = await startRes.json();
      const mission: MissionDTO = startData.mission;
      let currentContext: ClipContextState = startData.context;

      setMissions((prev) => [...prev, mission]);
      patchRun(runKey, (r) => ({ ...r, missionId: mission.id }));
      if (startData.initialLog) {
        appendSystemLog(startData.initialLog);
      }

      for (const sLog of selectorLogs.filter((l) => !l.accepted)) {
        appendSystemLog({
          missionId: mission.id,
          frameNumber: null,
          stepType: "FRAME_SELECTOR",
          message: sLog.reason,
        });
      }

      setPipelineState("ANALYZING");

      let lastTelemetry = resolveTelemetryPacket(manifest, 0);

      for (const frame of selectedFrames) {
        if (signal.aborted) return;

        const telemetry = resolveTelemetryPacket(manifest, frame.offsetSec);
        lastTelemetry = telemetry;
        setLiveTelemetry(telemetry);
        setActiveFramePreview(frame.thumbnailDataUrl);
        if (videoRef.current) {
          videoRef.current.pause();
          videoRef.current.currentTime = frame.offsetSec;
        }
        setStatusMessage(
          `Analyzing ${frame.frameNumber}/${selectedFrames.length} (${telemetry.zone} ${formatShortSimTime(telemetry.simulatedTimestamp)})`,
        );

        const isThisBucket = (b: SelectionBucketView) =>
          b.frameNumber === frame.frameNumber;
        patchBucket(runKey, isThisBucket, { status: "ANALYZING" });

        try {
          const sseRes = await fetchWithTimeout("/api/missions/analyze-frame", {
            timeoutMs: 75_000,
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              missionId: mission.id,
              frameNumber: frame.frameNumber,
              sharpnessScore: frame.sharpnessScore,
              sceneDelta: frame.sceneDelta,
              candidatesEvaluated: frame.candidatesEvaluated,
              candidateScores: frame.candidateScores,
              winnerOffsetExact: frame.winnerOffsetExact,
              imageBase64: frame.imageBase64,
              thumbnailDataUrl: frame.thumbnailDataUrl,
              offsetSec: frame.offsetSec,
            }),
            signal,
          });
  
          if (!sseRes.ok || !sseRes.body) {
            const parsedErr = await parseApiError(
              sseRes,
              "Frame analysis blocked",
            );
            const err = new Error(parsedErr.message) as Error & {
              isRateLimit?: boolean;
            };
            err.isRateLimit = parsedErr.isRateLimit;
            (err as Error & { fatal?: boolean }).fatal = FATAL_FRAME_STATUSES.has(
              sseRes.status,
            );
            throw err;
          }
  
          const reader = sseRes.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
  
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
  
            const chunks = buffer.split("\n\n");
            buffer = chunks.pop() ?? "";
  
            for (const chunk of chunks) {
              const eventLine = chunk
                .split("\n")
                .find((l) => l.startsWith("event: "));
              const dataLine = chunk
                .split("\n")
                .find((l) => l.startsWith("data: "));
              if (!eventLine || !dataLine) continue;
  
              const eventName = eventLine.slice(7).trim();
              const parsed = JSON.parse(dataLine.slice(6));
  
              if (eventName === "system_log") {
                appendSystemLog(parsed as SystemLogDTO);
              } else if (eventName === "context_update") {
                currentContext = parsed as ClipContextState;
                setLiveClipContext(currentContext);
              } else if (eventName === "frame_indexed") {
                setFrames((prev) => [...prev, parsed as FrameDTO]);
                patchBucket(runKey, isThisBucket, {
                  frameId: (parsed as FrameDTO).id,
                });
              } else if (eventName === "alert_raised") {
                // Upsert: an alert re-sent after a confirming re-ID replaces its earlier version.
                setAlerts((prev) => [
                  parsed as AlertDTO,
                  ...prev.filter((a) => a.id !== (parsed as AlertDTO).id),
                ]);
                setActiveTab("alerts");
              } else if (eventName === "curated_log") {
                setCuratedLogs((prev) => [...prev, parsed as CuratedLogDTO]);
              } else if (eventName === "done") {
                currentContext = parsed.context as ClipContextState;
                patchBucket(runKey, isThisBucket, { status: "ANALYZED" });
              } else if (eventName === "error") {
                throw new Error(parsed.message ?? "Frame stream error");
              }
            }
          }
        } catch (frameErr) {
          if (signal.aborted) return;
          const typed = frameErr as Error & { fatal?: boolean };
          patchBucket(runKey, isThisBucket, {
            status: "FAILED",
            error: typed.message,
          });
          if (typed.fatal) throw typed;
          // One slow/failed VLM call should not kill a multi-clip scenario: log it and move on.
          appendSystemLog({
            missionId: mission.id,
            frameNumber: frame.frameNumber,
            stepType: "VISION_OBSERVER",
            message: `Frame #${frame.frameNumber} (t=${frame.offsetSec}s) failed and was skipped: ${typed.message}`,
          });
        }
      }

      setStatusMessage(`Summarizing ${manifest.clipId}...`);
      const completeRes = await fetchWithTimeout("/api/missions/complete", {
        timeoutMs: 60_000,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          missionId: mission.id,
          endedAtSim: lastTelemetry.simulatedTimestamp,
        }),
        signal,
      });

      if (!completeRes.ok) {
        const parsedErr = await parseApiError(
          completeRes,
          "Could not finalize patrol summary",
        );
        setPipelineNotice(parsedErr);
      } else {
        const comp = await completeRes.json();
        const updatedMission: MissionDTO = comp.mission;
        setMissions((prev) =>
          prev.map((m) => (m.id === updatedMission.id ? updatedMission : m)),
        );
        if (updatedMission.oneSentenceSummary) {
          setLatestSummary(updatedMission.oneSentenceSummary);
        }
        if (comp.curatedLog) {
          setCuratedLogs((prev) => [...prev, comp.curatedLog as CuratedLogDTO]);
        }
        if (comp.systemLog) {
          appendSystemLog(comp.systemLog as SystemLogDTO);
        }
      }

      try {
        const logsRes = await fetchWithTimeout("/api/logs", {
          cache: "no-store",
          timeoutMs: 20_000,
        });
        if (logsRes.ok) {
          const d = await logsRes.json();
          setEntitySightings(d.entitySightings ?? []);
        }
      } catch {
        // Non-critical refresh; the next clip or page load re-hydrates.
      }
    },
    [appendSystemLog, patchBucket, patchRun],
  );

  const handleRunScenario = async (
    scenarioKey: "FORD_MULTI_VISIT" | "MIDNIGHT_LOITERING",
  ) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setFilterFrameIds(null);
    setFilterBanner(null);
    setPipelineNotice(null);

    try {
      const scenario = DEMO_SCENARIOS[scenarioKey];
      const clips: readonly DemoClipSpec[] = scenario.clips;
      // Resolve every clip's assets up front so the scenario plays back-to-back without gaps.
      const resolved = await Promise.all(
        clips.map(async (clip) => {
          const manifest = await fetchManifest(clip.scenarioPath);
          const videoUrl = manifest.video ?? "";
          const mp4Exists = videoUrl ? await checkAssetExists(videoUrl) : false;
          return { clip, manifest, videoUrl, mp4Exists };
        }),
      );

      for (const [index, { clip, manifest, videoUrl, mp4Exists }] of resolved.entries()) {
        if (controller.signal.aborted) return;
        setScenarioProgress({
          title: scenario.title,
          clipIndex: index + 1,
          clipCount: clips.length,
          clipLabel: clip.label,
        });

        await runSingleClip({
          manifest,
          videoUrl,
          sourceMode: mp4Exists ? "REAL_MP4" : "SYNTHETIC_PREVIEW",
          scenarioKind: clip.scenarioKind,
          signal: controller.signal,
        });
      }

      setPipelineState("COMPLETED");
      setStatusMessage(
        clips.length > 1 ? `Completed (${clips.length} clips)` : "Completed",
      );
    } catch (err) {
      if (controller.signal.aborted) return;
      const typed = err as Error & { isRateLimit?: boolean };
      const msg = typed?.message?.trim() || "Simulation encountered an error";
      setPipelineState("ERROR");
      setStatusMessage("Error");
      setPipelineNotice({
        message: msg,
        isRateLimit: Boolean(typed?.isRateLimit),
      });
    }
  };

  const handleCustomUpload = async (params: {
    videoUrl: string;
    manifest: ScenarioManifest;
  }) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setFilterFrameIds(null);
    setFilterBanner(null);
    setPipelineNotice(null);
    setScenarioProgress({
      title: "Custom upload",
      clipIndex: 1,
      clipCount: 1,
      clipLabel: params.manifest.title,
    });

    try {
      await runSingleClip({
        manifest: params.manifest,
        videoUrl: params.videoUrl,
        sourceMode: "CUSTOM_UPLOAD",
        signal: controller.signal,
      });
      setPipelineState("COMPLETED");
      setStatusMessage("Completed");
    } catch (err) {
      if (controller.signal.aborted) return;
      const typed = err as Error & { isRateLimit?: boolean };
      const msg = typed?.message?.trim() || "Custom upload analysis failed";
      setPipelineState("ERROR");
      setStatusMessage("Error");
      setPipelineNotice({
        message: msg,
        isRateLimit: Boolean(typed?.isRateLimit),
      });
    }
  };

  const handleReset = async () => {
    abortRef.current?.abort();
    hydrateGenerationRef.current++;
    const hadRateLimit = pipelineNotice?.isRateLimit;
    setPipelineState("IDLE");
    setStatusMessage("Resetting...");
    await fetch("/api/simulation/reset", { method: "POST" });

    setMissions([]);
    setFrames([]);
    setAlerts([]);
    setCuratedLogs([]);
    setSystemLogs([]);
    setEntitySightings([]);
    setLiveTelemetry(null);
    setLiveClipContext(createEmptyClipContext());
    setLatestSummary(null);
    setActiveVideoUrl(null);
    setVideoSourceMode(null);
    setActiveFramePreview(null);
    setFilterFrameIds(null);
    setFilterBanner(null);
    setActiveSearchQuery("");
    setScenarioProgress(null);
    setSelectionRuns([]);
    setInspectTarget(null);
    setPipelineNotice(
      hadRateLimit
        ? {
            message:
              "Simulation data cleared. Backend rate limits remain active until their cooldown window resets.",
            isRateLimit: true,
          }
        : null,
    );
    setStatusMessage("Ready");
  };

  const handleDirectSearch = async (query: string) => {
    setActiveSearchQuery(query);
    if (!query) {
      setFilterFrameIds(null);
      setFilterBanner(null);
      return;
    }

    const res = await fetch(`/api/frames?q=${encodeURIComponent(query)}`, {
      cache: "no-store",
    });
    if (res.ok) {
      const data = await res.json();
      const matched: FrameDTO[] = data.frames ?? [];
      setFilterFrameIds(matched.map((f) => f.id));
      setFilterBanner(`"${query}" (${matched.length} frames)`);
    }
  };

  const handleClearFilter = () => {
    setFilterFrameIds(null);
    setFilterBanner(null);
    setActiveSearchQuery("");
  };

  const handleHighlightFrames = (frameIds: number[], label: string) => {
    setFilterFrameIds(frameIds);
    setFilterBanner(label);
  };

  const handleSelectFrameById = (frameId: number) => {
    setInspectTarget({ kind: "frame", frameId });
  };

  const displayedFrames = useMemo(() => {
    if (!filterFrameIds) return frames;
    const set = new Set(filterFrameIds);
    return frames.filter((f) => set.has(f.id));
  }, [frames, filterFrameIds]);

  const isBusy =
    pipelineState === "EXTRACTING" || pipelineState === "ANALYZING";

  const zoneFrameCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const f of frames) counts[f.zone] = (counts[f.zone] ?? 0) + 1;
    return counts;
  }, [frames]);
  const zoneAlertCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const a of alerts) counts[a.zone] = (counts[a.zone] ?? 0) + 1;
    return counts;
  }, [alerts]);

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#0a0e14] text-slate-100">
      {/* Top Bar */}
      <header className="border-b border-[#1c2330] bg-[#0d1219] px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h1 className="text-sm font-semibold text-slate-100">
              FlytBase Security Analyst
            </h1>
            <span className="h-3.5 w-px bg-[#232c3b]" />
            <span
              className={`font-mono text-xs ${
                isBusy
                  ? "text-cyan-400"
                  : pipelineState === "ERROR"
                    ? "text-red-400"
                    : "text-slate-400"
              }`}
            >
              {statusMessage}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => handleRunScenario("FORD_MULTI_VISIT")}
              className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-45"
            >
              <Truck className="h-3.5 w-3.5" />
              Simulate Ford F150
            </button>

            <button
              type="button"
              disabled={isBusy}
              onClick={() => handleRunScenario("MIDNIGHT_LOITERING")}
              className="inline-flex items-center gap-1.5 rounded bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-45"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              Simulate Midnight Loitering
            </button>

            <button
              type="button"
              disabled={isBusy}
              onClick={() => setUploadOpen(true)}
              className="inline-flex items-center gap-1.5 rounded border border-[#232c3b] bg-[#141b26] px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-[#1b2433] disabled:opacity-45"
            >
              <Upload className="h-3.5 w-3.5" />
              Upload clip
            </button>

            <button
              type="button"
              onClick={handleReset}
              className="inline-flex items-center gap-1.5 rounded border border-[#232c3b] bg-[#0a0e14] px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:border-red-500/50 hover:text-red-200"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset
            </button>
          </div>
        </div>

        {/* Telemetry Strip */}
        <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-[#161c27] pt-2 font-mono text-[11px] tabular-nums text-slate-400">
          <span>
            DRONE{" "}
            <strong className="font-medium text-slate-200">
              {liveTelemetry?.droneId ?? "FLYT-DOCK-01"}
            </strong>
          </span>
          <span>
            ZONE{" "}
            <strong className="font-medium text-slate-200">
              {liveTelemetry ? `${liveTelemetry.zoneName} (${liveTelemetry.zone})` : "DOCK"}
            </strong>
          </span>
          <span>
            CLOCK{" "}
            <strong className="font-medium text-slate-200">
              {liveTelemetry
                ? formatShortSimTime(liveTelemetry.simulatedTimestamp)
                : "--:--:--"}
            </strong>
          </span>
          <span>
            ALT{" "}
            <strong className="font-medium text-slate-200">
              {liveTelemetry ? `${liveTelemetry.altitudeM}m` : "0.0m"}
            </strong>
          </span>
          <span>
            GPS{" "}
            <strong className="font-medium text-slate-200">
              {liveTelemetry
                ? `${liveTelemetry.lat.toFixed(4)}, ${liveTelemetry.lng.toFixed(4)}`
                : "—"}
            </strong>
          </span>
          <span className="ml-auto">
            INDEXED FRAMES{" "}
            <strong className="font-medium text-slate-100">
              {frames.length}
            </strong>
          </span>
        </div>
      </header>

      {/* Main Split */}
      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1fr_360px]">
        <main className="min-h-0 space-y-3 overflow-y-auto p-3.5">
          {pipelineNotice && (
            <div
              className={`flex items-start justify-between gap-3 rounded border p-2.5 text-xs ${
                pipelineNotice.isRateLimit
                  ? "border-amber-500/40 bg-amber-950/35 text-amber-100"
                  : "border-red-500/40 bg-red-950/35 text-red-100"
              }`}
            >
              <div className="flex items-start gap-2">
                <AlertTriangle
                  className={`mt-0.5 h-4 w-4 shrink-0 ${
                    pipelineNotice.isRateLimit
                      ? "text-amber-400"
                      : "text-red-400"
                  }`}
                />
                <p>{pipelineNotice.message}</p>
              </div>
              <button
                type="button"
                onClick={() => setPipelineNotice(null)}
                className="opacity-75 hover:opacity-100"
                aria-label="Dismiss"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Row 1: Camera Feed + Patrol Timeline & Context */}
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-[1.15fr_0.85fr]">
            <section className="rounded border border-[#1c2330] bg-[#11161e] p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Camera feed
                  {scenarioProgress && (
                    <span className="ml-2 font-mono text-[10px] normal-case tracking-normal text-cyan-300">
                      {scenarioProgress.clipCount > 1
                        ? `clip ${scenarioProgress.clipIndex}/${scenarioProgress.clipCount} · `
                        : ""}
                      {scenarioProgress.clipLabel}
                    </span>
                  )}
                </span>
                {videoSourceMode && (
                  <span className="font-mono text-[10px] text-slate-400">
                    {videoSourceMode === "REAL_MP4"
                      ? "clip: mp4"
                      : videoSourceMode === "CUSTOM_UPLOAD"
                        ? "clip: upload"
                        : "clip: synthetic"}
                  </span>
                )}
              </div>

              <div className="relative aspect-video overflow-hidden rounded border border-[#1c2330] bg-black">
                {activeVideoUrl ? (
                  <video
                    ref={videoRef}
                    key={activeVideoUrl}
                    src={activeVideoUrl}
                    controls
                    autoPlay={!isBusy}
                    muted
                    loop={!isBusy}
                    playsInline
                    preload="auto"
                    className="h-full w-full object-cover"
                  />
                ) : activeFramePreview ? (
                  <img
                    src={activeFramePreview}
                    alt="Active analyzed frame"
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full flex-col items-center justify-center gap-1.5 text-slate-500">
                    <Play className="h-6 w-6 text-slate-700" />
                    <span className="text-xs">No active feed</span>
                  </div>
                )}

                {liveTelemetry && (
                  <div className="pointer-events-none absolute left-2 top-2 rounded bg-black/75 px-2 py-0.5 font-mono text-[10px] text-cyan-300">
                    {liveTelemetry.zone} {formatShortSimTime(liveTelemetry.simulatedTimestamp)} {liveTelemetry.altitudeM}m
                  </div>
                )}
              </div>

              {latestSummary && (
                <div className="mt-2 border-t border-[#1c2330] pt-2 text-xs text-slate-200">
                  <span className="font-mono text-[10px] uppercase text-emerald-400">
                    Summary{" "}
                  </span>
                  {latestSummary}
                </div>
              )}
            </section>

            {/* Site plan + Patrols & Active Context */}
            <section className="flex flex-col gap-2.5 rounded border border-[#1c2330] bg-[#11161e] p-3">
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                    Site plan
                  </span>
                  <span className="font-mono text-[10px] text-slate-500">
                    {SITE.name}
                  </span>
                </div>
                <div className="overflow-hidden rounded border border-[#1c2330]">
                  <SitePlanMap
                    activeZone={isBusy ? (liveTelemetry?.zone ?? null) : null}
                    alertCounts={zoneAlertCounts}
                    frameCounts={zoneFrameCounts}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Patrol timeline
                </span>
                <span className="font-mono text-[11px] text-slate-500">
                  {missions.length} patrol(s)
                </span>
              </div>

              <div className="max-h-40 space-y-1.5 overflow-y-auto">
                {missions.length === 0 ? (
                  <p className="py-4 text-center text-xs text-slate-500">
                    No patrols recorded
                  </p>
                ) : (
                  missions.map((m) => {
                    const missionAlerts = alerts.filter(
                      (a) => a.missionId === m.id,
                    );
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          const ids = frames
                            .filter((f) => f.missionId === m.id)
                            .map((f) => f.id);
                          handleHighlightFrames(
                            ids,
                            `${m.zone} (${ids.length} frames)`,
                          );
                        }}
                        className="w-full rounded border border-[#1c2330] bg-[#0a0e14] p-2 text-left hover:border-cyan-500/40"
                      >
                        <div className="flex items-center justify-between font-mono text-[11px]">
                          <span className="text-slate-200">
                            {formatShortSimTime(m.startedAtSim)} {m.zone}
                          </span>
                          <span
                            className={
                              missionAlerts.length > 0
                                ? "text-red-400"
                                : m.status === "COMPLETED"
                                  ? "text-emerald-400"
                                  : "text-cyan-400"
                            }
                          >
                            {missionAlerts.length > 0
                              ? `${missionAlerts.length} alert`
                              : m.status.toLowerCase()}
                          </span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-[11px] text-slate-400">
                          {m.oneSentenceSummary ?? m.title}
                        </p>
                      </button>
                    );
                  })
                )}
              </div>

              <div className="mt-auto border-t border-[#1c2330] pt-2.5 text-xs">
                <div className="font-mono text-[10px] uppercase text-slate-400">
                  Active clip context
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-slate-300">
                  {liveClipContext.runningNarrative || "Waiting for clip frames."}
                </p>
                {Object.values(liveClipContext.entityDwellMap).length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {Object.values(liveClipContext.entityDwellMap).map((ent) => (
                      <span
                        key={ent.trackId}
                        className="rounded border border-[#232c3b] bg-[#0a0e14] px-2 py-0.5 font-mono text-[10px] text-slate-300"
                        title={ent.appearance}
                      >
                        <span className="text-slate-500">{ent.trackId}</span>
                        {ent.entityKey && (
                          <span className="text-cyan-300"> → {entityTag(ent.entityKey)}</span>
                        )}{" "}
                        {ent.displayLabel} · {ent.dwellSeconds}s
                      </span>
                    ))}
                  </div>
                )}

              </div>
            </section>
          </div>

          {/* Cross-patrol day memory */}
          <DayMemoryPanel
            missions={missions}
            entities={entitySightings}
            frames={frames}
            alerts={alerts}
            onHighlightFrames={handleHighlightFrames}
          />

          {/* Row 2: Logs & Alerts */}
          <section className="rounded border border-[#1c2330] bg-[#11161e]">
            <div className="flex items-center gap-1 border-b border-[#1c2330] px-3 py-1.5">
              <button
                type="button"
                onClick={() => setActiveTab("curated")}
                className={`rounded px-2.5 py-1 text-xs font-medium ${
                  activeTab === "curated"
                    ? "bg-[#1b2433] text-slate-100"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                Curated log ({curatedLogs.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("alerts")}
                className={`rounded px-2.5 py-1 text-xs font-medium ${
                  activeTab === "alerts"
                    ? "bg-red-950/60 text-red-200"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                Alerts ({alerts.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("system")}
                className={`rounded px-2.5 py-1 text-xs font-medium ${
                  activeTab === "system"
                    ? "bg-[#1b2433] text-slate-100"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                System log ({systemLogs.length})
              </button>
            </div>

            <div className="max-h-60 overflow-y-auto p-3">
              {activeTab === "curated" && (
                <div className="space-y-1.5">
                  {curatedLogs.length === 0 ? (
                    <p className="text-xs text-slate-500">No curated events.</p>
                  ) : (
                    curatedLogs.map((log) => (
                      <div
                        key={log.id}
                        className="flex items-center justify-between gap-3 rounded border border-[#1c2330] bg-[#0a0e14] px-3 py-2 text-xs"
                      >
                        <div className="flex items-center gap-2.5">
                          {log.category === "NORMAL" ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          ) : log.category === "VEHICLE" ? (
                            <Truck className="h-3.5 w-3.5 shrink-0 text-blue-400" />
                          ) : (
                            <UserCheck className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                          )}
                          <div>
                            <span className="font-mono text-[11px] text-slate-500">
                              {formatShortSimTime(log.simulatedTimestamp)}{" "}
                              {log.zone}
                            </span>
                            <p className="text-slate-200">{log.summary}</p>
                          </div>
                        </div>
                        {log.linkedFrameId && (
                          <button
                            type="button"
                            onClick={() =>
                              handleSelectFrameById(log.linkedFrameId!)
                            }
                            className="shrink-0 font-mono text-[11px] text-cyan-400 hover:underline"
                          >
                            #{log.linkedFrameId}
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}

              {activeTab === "alerts" && (
                <div className="space-y-2">
                  {alerts.length === 0 ? (
                    <p className="text-xs text-slate-500">No alerts raised.</p>
                  ) : (
                    alerts.map((alert) => (
                      <div
                        key={alert.id}
                        className={`rounded border p-2.5 text-xs ${
                          SEVERITY_STYLES[alert.severity] ??
                          SEVERITY_STYLES.INFO
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 font-medium">
                            <span className="rounded bg-black/40 px-1.5 py-0.5 font-mono text-[10px]">
                              {alert.severity}
                            </span>
                            <span>{alert.title}</span>
                          </div>
                          <div className="flex items-center gap-2 font-mono text-[11px] opacity-85">
                            <span>
                              {alert.zone}{" "}
                              {formatShortSimTime(alert.simulatedTimestamp)}
                            </span>
                            {alert.frameId && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleSelectFrameById(alert.frameId!)
                                }
                                className="text-cyan-300 hover:underline"
                              >
                                #{alert.frameId}
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="mt-1 opacity-90">{alert.reasoning}</p>
                        <p className="mt-1 text-[11px] opacity-85">
                          Action: {alert.recommendation}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              )}

              {activeTab === "system" && (
                <div className="space-y-1 font-mono text-[11px]">
                  {systemLogs.length === 0 ? (
                    <p className="text-slate-500">No system trace yet.</p>
                  ) : (
                    systemLogs.map((log, i) => (
                      <div
                        key={log.id ?? `${i}-${log.stepType}`}
                        className="flex items-start gap-2 py-0.5"
                      >
                        <span
                          className={`mt-0.5 shrink-0 rounded border px-1.5 text-[9px] ${
                            STEP_BADGE_COLORS[log.stepType] ??
                            STEP_BADGE_COLORS.DB_INDEX
                          }`}
                        >
                          {log.stepType}
                        </span>
                        <span className="text-slate-500">
                          {log.frameNumber != null ? `F${log.frameNumber}` : "--"}
                        </span>
                        <span className="text-slate-300">{log.message}</span>
                      </div>
                    ))
                  )}
                  <div ref={sysLogEndRef} />
                </div>
              )}
            </div>
          </section>

          {/* Frame selection: every sampled candidate and its fate */}
          <FrameSelectionPanel
            runs={selectionRuns}
            onInspect={setInspectTarget}
          />

          {/* Row 3: Frame Index */}
          <section className="rounded border border-[#1c2330] bg-[#11161e] p-3">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
                <Camera className="h-3.5 w-3.5 text-slate-400" />
                Frame index ({displayedFrames.length})
              </div>
              {filterBanner && (
                <div className="flex items-center gap-2 font-mono text-[11px] text-cyan-300">
                  <span>{filterBanner}</span>
                  <button
                    type="button"
                    onClick={handleClearFilter}
                    className="underline hover:text-white"
                  >
                    Clear
                  </button>
                </div>
              )}
            </div>

            {displayedFrames.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">
                {frames.length === 0
                  ? "No frames indexed."
                  : "No frames match the active filter."}
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
                {displayedFrames.map((frame) => (
                  <button
                    key={frame.id}
                    type="button"
                    onClick={() =>
                      setInspectTarget({ kind: "frame", frameId: frame.id })
                    }
                    className="overflow-hidden rounded border border-[#1c2330] bg-[#0a0e14] text-left hover:border-cyan-500/50"
                  >
                    <div className="relative aspect-video bg-black">
                      <img
                        src={frame.thumbnailDataUrl}
                        alt={frame.sceneCaption}
                        className="h-full w-full object-cover"
                      />
                      <span className="absolute left-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300">
                        #{frame.id} {formatShortSimTime(frame.simulatedTimestamp)}
                      </span>
                    </div>
                    <div className="p-2">
                      <div className="flex items-center justify-between font-mono text-[10px] text-slate-500">
                        <span>{frame.zone}</span>
                        <span>sharp {frame.sharpnessScore}</span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] text-slate-300">
                        {frame.sceneCaption}
                      </p>
                      {frame.objects.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {frame.objects.slice(0, 2).map((o, idx) => (
                            <span
                              key={idx}
                              className="rounded border border-[#232c3b] bg-[#11161e] px-1.5 py-0.5 text-[10px] text-slate-300"
                            >
                              {o.label}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </section>
        </main>

        <SideChatPanel
          frames={frames}
          activeSearchQuery={activeSearchQuery}
          onDirectSearch={handleDirectSearch}
          onClearFilter={handleClearFilter}
          onHighlightFrames={handleHighlightFrames}
          onSelectFrameById={handleSelectFrameById}
        />
      </div>

      <UploadClipModal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        onSubmit={handleCustomUpload}
      />

      <FrameDetailModal
        target={inspectTarget}
        frames={frames}
        runs={selectionRuns}
        onNavigate={setInspectTarget}
        onClose={() => setInspectTarget(null)}
      />
    </div>
  );
}
