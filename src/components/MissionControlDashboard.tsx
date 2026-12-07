"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  MessageSquare,
  Moon,
  Play,
  Search,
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
import { getZone, isZoneId, SITE } from "@/lib/site/site-plan";

const zoneLabel = (z: string) => (isZoneId(z) ? getZone(z).name : z);

const SEVERITY_BORDER: Record<string, string> = {
  CRITICAL: "border-l-red-500",
  HIGH: "border-l-orange-500",
  MEDIUM: "border-l-amber-400",
  INFO: "border-l-slate-500",
};
const SEVERITY_PILL: Record<string, string> = {
  CRITICAL: "bg-red-500 text-white",
  HIGH: "bg-orange-500 text-white",
  MEDIUM: "bg-amber-400/90 text-black",
  INFO: "bg-slate-600 text-white",
};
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

type ActiveTab = "alerts" | "memory" | "frames" | "selection" | "events" | "system";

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

  const [activeTab, setActiveTab] = useState<ActiveTab>("alerts");
  const [chatOpen, setChatOpen] = useState(true);
  const [dismissedAlertIds, setDismissedAlertIds] = useState<number[]>([]);
  const [frameSearchInput, setFrameSearchInput] = useState("");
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
      setActiveTab("frames");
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
    setActiveTab("frames");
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

  const severityRank: Record<string, number> = { CRITICAL: 3, HIGH: 2, MEDIUM: 1, INFO: 0 };
  const sortedAlerts = [...alerts].sort(
    (a, b) => b.simulatedTimestamp.localeCompare(a.simulatedTimestamp),
  );
  const topAlert = sortedAlerts
    .filter((a) => (severityRank[a.severity] ?? 0) >= 2 && !dismissedAlertIds.includes(a.id))[0];
  const criticalCount = alerts.filter((a) => a.severity === "CRITICAL").length;
  // When idle, the camera shows the latest evidence instead of an empty black box.
  const posterFrame =
    frames.find((f) => f.id === sortedAlerts[0]?.frameId) ?? frames[frames.length - 1] ?? null;

  const tabs: Array<{ id: ActiveTab; label: string; count?: number; tone?: "alert" }> = [
    { id: "alerts", label: "Alerts", count: alerts.length, tone: alerts.length > 0 ? "alert" : undefined },
    { id: "memory", label: "Day memory", count: entitySightings.filter((e) => /^[a-z]+-\d{8}-\d+$/.test(e.entityKey)).length },
    { id: "frames", label: "Frames", count: frames.length },
    { id: "selection", label: "Frame selection" },
    { id: "events", label: "Event log", count: curatedLogs.length },
    { id: "system", label: "System trace" },
  ];

  const secondaryBtn =
    "inline-flex h-8 items-center gap-1.5 rounded-md border border-[#222a36] bg-[#121821] px-3 text-[13px] text-slate-200 transition-colors hover:border-[#2e3848] hover:bg-[#161e29] disabled:pointer-events-none disabled:opacity-40";

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#0b0f15] text-[13px] text-slate-200">
      {/* Top bar */}
      <header className="flex h-14 shrink-0 items-center gap-4 border-b border-[#1a212c] bg-[#0d121a] px-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-cyan-500/15 text-cyan-300">
            <ShieldAlert className="h-4 w-4" />
          </div>
          <div className="min-w-0 leading-tight">
            <div className="text-sm font-semibold text-slate-100">Security Analyst</div>
            <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  isBusy ? "animate-pulse bg-cyan-400" : pipelineState === "ERROR" ? "bg-red-400" : "bg-emerald-400"
                }`}
              />
              <span className="truncate">{statusMessage}</span>
            </div>
          </div>
        </div>

        <div className="hidden items-center gap-4 border-l border-[#1a212c] pl-4 font-mono text-[11px] tabular-nums text-slate-500 xl:flex">
          <span>{liveTelemetry?.droneId ?? "FLYT-DOCK-01"}</span>
          <span className="text-slate-300">{liveTelemetry ? liveTelemetry.zoneName : "Docked"}</span>
          {liveTelemetry && <span className="text-slate-300">{formatShortSimTime(liveTelemetry.simulatedTimestamp)}</span>}
          {liveTelemetry && <span>{liveTelemetry.altitudeM}m</span>}
        </div>

        <div className="ml-auto flex items-center gap-2">
          <button type="button" disabled={isBusy} onClick={() => handleRunScenario("FORD_MULTI_VISIT")} className={secondaryBtn}>
            <Truck className="h-3.5 w-3.5 text-slate-400" />
            Ford F150 patrols
          </button>
          <button type="button" disabled={isBusy} onClick={() => handleRunScenario("MIDNIGHT_LOITERING")} className={secondaryBtn}>
            <Moon className="h-3.5 w-3.5 text-slate-400" />
            Midnight loitering
          </button>
          <button type="button" disabled={isBusy} onClick={() => setUploadOpen(true)} className={secondaryBtn}>
            <Upload className="h-3.5 w-3.5 text-slate-400" />
            Upload
          </button>
          <button
            type="button"
            onClick={handleReset}
            title="Clear all patrols, frames and alerts"
            className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] text-slate-400 hover:bg-[#161e29] hover:text-slate-200"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset
          </button>

          <span className="mx-1 h-5 w-px bg-[#1a212c]" />

          <button
            type="button"
            onClick={() => setActiveTab("alerts")}
            className={`inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] ${
              criticalCount > 0
                ? "bg-red-500/15 text-red-200 hover:bg-red-500/25"
                : alerts.length > 0
                  ? "bg-amber-500/10 text-amber-200 hover:bg-amber-500/20"
                  : "text-slate-400 hover:bg-[#161e29]"
            }`}
            title="Alerts"
          >
            <Bell className="h-3.5 w-3.5" />
            {alerts.length}
          </button>
          <button
            type="button"
            onClick={() => setChatOpen((v) => !v)}
            className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium ${
              chatOpen ? "bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25" : "bg-cyan-600 text-white hover:bg-cyan-500"
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            Ask analyst
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <main className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {pipelineNotice && (
            <div
              className={`flex items-start justify-between gap-3 rounded-lg border px-3 py-2.5 ${
                pipelineNotice.isRateLimit
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-100"
                  : "border-red-500/30 bg-red-500/10 text-red-100"
              }`}
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 opacity-80" />
                <p>{pipelineNotice.message}</p>
              </div>
              <button type="button" onClick={() => setPipelineNotice(null)} className="opacity-60 hover:opacity-100" aria-label="Dismiss">
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {topAlert && (
            <div
              className={`flex items-center gap-3 rounded-lg border px-3.5 py-2.5 ${
                topAlert.severity === "CRITICAL"
                  ? "border-red-500/40 bg-red-500/10"
                  : "border-orange-500/35 bg-orange-500/10"
              }`}
            >
              <span
                className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                  topAlert.severity === "CRITICAL" ? "bg-red-500 text-white" : "bg-orange-500 text-white"
                }`}
              >
                {topAlert.severity}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-slate-100">{topAlert.title}</div>
                <div className="truncate text-[12px] text-slate-400">
                  {formatShortSimTime(topAlert.simulatedTimestamp)} · {zoneLabel(topAlert.zone)} · {topAlert.recommendation}
                </div>
              </div>
              {topAlert.frameId && (
                <button type="button" onClick={() => handleSelectFrameById(topAlert.frameId!)} className={secondaryBtn}>
                  View evidence
                </button>
              )}
              <button type="button" onClick={() => setActiveTab("alerts")} className={secondaryBtn}>
                All alerts
              </button>
              <button
                type="button"
                onClick={() => setDismissedAlertIds((ids) => [...ids, topAlert.id])}
                className="text-slate-500 hover:text-slate-200"
                aria-label="Dismiss"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {/* Live view */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
            <section className="overflow-hidden rounded-lg border border-[#1a212c] bg-[#0f141b]">
              <div className="flex h-10 items-center justify-between border-b border-[#1a212c] px-3.5">
                <span className="font-medium text-slate-200">Camera</span>
                <span className="text-[12px] text-slate-500">
                  {scenarioProgress
                    ? `${scenarioProgress.clipCount > 1 ? `Clip ${scenarioProgress.clipIndex} of ${scenarioProgress.clipCount} · ` : ""}${scenarioProgress.clipLabel}`
                    : videoSourceMode === "CUSTOM_UPLOAD"
                      ? "Uploaded clip"
                      : "Docked · idle"}
                </span>
              </div>
              <div className="relative aspect-video bg-black">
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
                  <img src={activeFramePreview} alt="Active analyzed frame" className="h-full w-full object-cover" />
                ) : posterFrame ? (
                  <button
                    type="button"
                    onClick={() => setInspectTarget({ kind: "frame", frameId: posterFrame.id })}
                    className="group relative block h-full w-full"
                  >
                    <img src={posterFrame.thumbnailDataUrl} alt={posterFrame.sceneCaption} className="h-full w-full object-cover opacity-80 transition-opacity group-hover:opacity-100" />
                    <span className="absolute bottom-3 left-3 rounded-md bg-black/70 px-2 py-1 text-[12px] text-slate-200 backdrop-blur-sm">
                      {sortedAlerts[0]?.frameId === posterFrame.id ? "Latest alert evidence" : "Latest frame"} · {formatShortSimTime(posterFrame.simulatedTimestamp)} · {zoneLabel(posterFrame.zone)}
                    </span>
                  </button>
                ) : (
                  <div className="flex h-full flex-col items-center justify-center gap-2 text-slate-500">
                    <Play className="h-6 w-6 text-slate-700" />
                    <span>Run a patrol or upload a clip to start</span>
                  </div>
                )}
                {liveTelemetry && (
                  <div className="pointer-events-none absolute left-3 top-3 rounded-md bg-black/70 px-2 py-1 font-mono text-[11px] text-slate-100 backdrop-blur-sm">
                    {liveTelemetry.zoneName} · {formatShortSimTime(liveTelemetry.simulatedTimestamp)} · {liveTelemetry.altitudeM}m
                  </div>
                )}
              </div>
              {latestSummary && (
                <p className="border-t border-[#1a212c] px-3.5 py-2.5 text-[13px] leading-relaxed text-slate-300">
                  <span className="mr-1.5 text-slate-500">Last patrol</span>
                  {latestSummary}
                </p>
              )}
            </section>

            <div className="flex min-w-0 flex-col gap-4">
              <section className="overflow-hidden rounded-lg border border-[#1a212c] bg-[#0f141b]">
                <div className="flex h-10 items-center justify-between border-b border-[#1a212c] px-3.5">
                  <span className="font-medium text-slate-200">Site</span>
                  <span className="text-[12px] text-slate-500">{SITE.name}</span>
                </div>
                <div className="p-2">
                  <SitePlanMap
                    activeZone={isBusy ? (liveTelemetry?.zone ?? null) : null}
                    alertCounts={zoneAlertCounts}
                    frameCounts={zoneFrameCounts}
                  />
                </div>
              </section>

              <section className="flex-1 rounded-lg border border-[#1a212c] bg-[#0f141b]">
                <div className="flex h-10 items-center justify-between border-b border-[#1a212c] px-3.5">
                  <span className="font-medium text-slate-200">{isBusy ? "Now analysing" : "Patrols today"}</span>
                  <span className="text-[12px] text-slate-500">{missions.length} patrol{missions.length === 1 ? "" : "s"}</span>
                </div>
                {isBusy ? (
                  <div className="space-y-2 p-3.5">
                    <p className="leading-relaxed text-slate-300">
                      {liveClipContext.runningNarrative || "Waiting for the first analysed frame…"}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {Object.values(liveClipContext.entityDwellMap).map((ent) => (
                        <span key={ent.trackId} title={ent.appearance} className="rounded-md bg-[#151c26] px-2 py-1 text-[12px] text-slate-300">
                          <span className="font-mono text-cyan-300">{ent.entityKey ? entityTag(ent.entityKey) : ent.trackId}</span>{" "}
                          {ent.displayLabel} · {ent.dwellSeconds}s
                        </span>
                      ))}
                    </div>
                  </div>
                ) : missions.length === 0 ? (
                  <p className="p-3.5 text-slate-500">No patrols yet.</p>
                ) : (
                  <ul className="divide-y divide-[#1a212c]">
                    {missions.map((m) => {
                      const n = alerts.filter((a) => a.missionId === m.id).length;
                      return (
                        <li key={m.id}>
                          <button
                            type="button"
                            onClick={() => {
                              const ids = frames.filter((f) => f.missionId === m.id).map((f) => f.id);
                              handleHighlightFrames(ids, `${zoneLabel(m.zone)} patrol at ${formatShortSimTime(m.startedAtSim).slice(0, 5)}`);
                            }}
                            className="flex w-full items-center gap-3 px-3.5 py-2 text-left hover:bg-[#131a23]"
                          >
                            <span className="w-11 shrink-0 font-mono text-[12px] text-slate-400">{formatShortSimTime(m.startedAtSim).slice(0, 5)}</span>
                            <span className="min-w-0 flex-1 truncate text-slate-200">{zoneLabel(m.zone)}</span>
                            {n > 0 ? (
                              <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[11px] text-red-300">{n} alert{n === 1 ? "" : "s"}</span>
                            ) : (
                              <span className="text-[11px] text-slate-500">{m.status === "COMPLETED" ? "clear" : "running"}</span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </div>
          </div>

          {/* Workspace */}
          <section className="rounded-lg border border-[#1a212c] bg-[#0f141b]">
            <div className="flex items-center gap-1 overflow-x-auto border-b border-[#1a212c] px-2">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveTab(t.id)}
                  className={`relative flex h-10 shrink-0 items-center gap-1.5 px-3 text-[13px] ${
                    activeTab === t.id ? "text-slate-100" : "text-slate-500 hover:text-slate-300"
                  }`}
                >
                  {t.label}
                  {typeof t.count === "number" && t.count > 0 && (
                    <span
                      className={`rounded px-1.5 text-[11px] ${
                        t.tone === "alert" ? "bg-red-500/20 text-red-300" : "bg-[#1a212c] text-slate-400"
                      }`}
                    >
                      {t.count}
                    </span>
                  )}
                  {activeTab === t.id && <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-cyan-400" />}
                </button>
              ))}
            </div>

            <div className="p-3.5">
              {activeTab === "alerts" &&
                (sortedAlerts.length === 0 ? (
                  <p className="py-6 text-center text-slate-500">No alerts raised. Alerts appear here the moment a rule fires.</p>
                ) : (
                  <ul className="space-y-2">
                    {sortedAlerts.map((alert) => (
                      <li
                        key={alert.id}
                        className={`rounded-lg border border-[#1a212c] border-l-[3px] bg-[#0b0f15] px-3.5 py-3 ${
                          SEVERITY_BORDER[alert.severity] ?? SEVERITY_BORDER.INFO
                        }`}
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${SEVERITY_PILL[alert.severity] ?? SEVERITY_PILL.INFO}`}>
                            {alert.severity}
                          </span>
                          <span className="font-medium text-slate-100">{alert.title}</span>
                          <span className="ml-auto text-[12px] text-slate-500">
                            {formatShortSimTime(alert.simulatedTimestamp)} · {zoneLabel(alert.zone)}
                          </span>
                        </div>
                        <p className="mt-1.5 leading-relaxed text-slate-400">{alert.reasoning}</p>
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                          <p className="text-slate-200">
                            <span className="text-slate-500">Action · </span>
                            {alert.recommendation}
                          </p>
                          {alert.frameId && (
                            <button type="button" onClick={() => handleSelectFrameById(alert.frameId!)} className="text-[12px] text-cyan-300 hover:underline">
                              View frame #{alert.frameId}
                            </button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                ))}

              {activeTab === "memory" && (
                <DayMemoryPanel
                  missions={missions}
                  entities={entitySightings}
                  frames={frames}
                  alerts={alerts}
                  onHighlightFrames={handleHighlightFrames}
                />
              )}

              {activeTab === "selection" && <FrameSelectionPanel runs={selectionRuns} onInspect={setInspectTarget} />}

              {activeTab === "frames" && (
                <div>
                  <div className="mb-3 flex flex-wrap items-center gap-2">
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleDirectSearch(frameSearchInput.trim());
                      }}
                      className="relative w-full max-w-xs"
                    >
                      <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-500" />
                      <input
                        value={frameSearchInput}
                        onChange={(e) => setFrameSearchInput(e.target.value)}
                        placeholder="Search frames: truck, MAIN_GATE, 00:01"
                        className="h-8 w-full rounded-md border border-[#222a36] bg-[#0b0f15] pl-8 pr-2 text-[13px] text-slate-100 placeholder:text-slate-600 focus:border-cyan-500/60 focus:outline-none"
                      />
                    </form>
                    {["truck", "person", "MAIN_GATE", "GARAGE"].map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => {
                          setFrameSearchInput(tag);
                          void handleDirectSearch(tag);
                        }}
                        className={`h-7 rounded-md px-2 text-[12px] ${
                          activeSearchQuery === tag ? "bg-cyan-500/15 text-cyan-200" : "text-slate-400 hover:bg-[#161e29] hover:text-slate-200"
                        }`}
                      >
                        {tag}
                      </button>
                    ))}
                    {filterBanner && (
                      <span className="ml-auto flex items-center gap-2 rounded-md bg-cyan-500/10 px-2 py-1 text-[12px] text-cyan-200">
                        {filterBanner}
                        <button
                          type="button"
                          onClick={() => {
                            setFrameSearchInput("");
                            handleClearFilter();
                          }}
                          className="text-cyan-300 hover:text-white"
                          aria-label="Clear filter"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    )}
                  </div>
                  {displayedFrames.length === 0 ? (
                    <p className="py-6 text-center text-slate-500">
                      {frames.length === 0 ? "No frames indexed yet." : "No frames match this filter."}
                    </p>
                  ) : (
                    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 2xl:grid-cols-4">
                      {displayedFrames.map((frame) => {
                        const tags = [...new Set(frame.objects.map((o) => (o.entityKey ? entityTag(o.entityKey) : null)).filter(Boolean))];
                        const frameAlert = alerts.some((a) => a.frameId === frame.id);
                        return (
                          <button
                            key={frame.id}
                            type="button"
                            onClick={() => setInspectTarget({ kind: "frame", frameId: frame.id })}
                            className={`group overflow-hidden rounded-lg border bg-[#0b0f15] text-left transition-colors ${
                              frameAlert ? "border-red-500/50" : "border-[#1a212c] hover:border-[#2e3848]"
                            }`}
                          >
                            <div className="relative aspect-video bg-black">
                              <img src={frame.thumbnailDataUrl} alt={frame.sceneCaption} className="h-full w-full object-cover" />
                              <span className="absolute left-2 top-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[11px] text-slate-100">
                                {formatShortSimTime(frame.simulatedTimestamp)}
                              </span>
                              {tags.length > 0 && (
                                <span className="absolute right-2 top-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[11px] text-cyan-300">
                                  {tags.join(" ")}
                                </span>
                              )}
                            </div>
                            <div className="px-2.5 py-2">
                              <div className="flex items-center justify-between text-[11px] text-slate-500">
                                <span>{zoneLabel(frame.zone)}</span>
                                <span>#{frame.id}</span>
                              </div>
                              <p className="mt-1 line-clamp-2 text-[12px] leading-snug text-slate-300">{frame.sceneCaption}</p>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {activeTab === "events" &&
                (curatedLogs.length === 0 ? (
                  <p className="py-6 text-center text-slate-500">No events yet.</p>
                ) : (
                  <ul className="divide-y divide-[#1a212c]">
                    {curatedLogs.map((log) => (
                      <li key={log.id} className="flex items-start gap-3 py-2.5">
                        {log.category === "NORMAL" ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400/80" />
                        ) : log.category === "VEHICLE" ? (
                          <Truck className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
                        ) : (
                          <UserCheck className="mt-0.5 h-4 w-4 shrink-0 text-amber-400/80" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="text-[12px] text-slate-500">
                            {formatShortSimTime(log.simulatedTimestamp)} · {zoneLabel(log.zone)}
                          </div>
                          <p className="text-slate-200">{log.summary}</p>
                        </div>
                        {log.linkedFrameId && (
                          <button type="button" onClick={() => handleSelectFrameById(log.linkedFrameId!)} className="shrink-0 text-[12px] text-cyan-300 hover:underline">
                            #{log.linkedFrameId}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                ))}

              {activeTab === "system" && (
                <div className="max-h-[420px] space-y-1 overflow-y-auto font-mono text-[11px]">
                  {systemLogs.length === 0 ? (
                    <p className="text-slate-500">No trace yet.</p>
                  ) : (
                    systemLogs.map((log, i) => (
                      <div key={log.id ?? `${i}-${log.stepType}`} className="flex items-start gap-2 py-0.5">
                        <span className={`mt-0.5 shrink-0 rounded border px-1.5 text-[9px] ${STEP_BADGE_COLORS[log.stepType] ?? STEP_BADGE_COLORS.DB_INDEX}`}>
                          {log.stepType}
                        </span>
                        <span className="text-slate-500">{log.frameNumber != null ? `F${log.frameNumber}` : "--"}</span>
                        <span className="text-slate-300">{log.message}</span>
                      </div>
                    ))
                  )}
                  <div ref={sysLogEndRef} />
                </div>
              )}
            </div>
          </section>
        </main>

        {chatOpen && (
          <aside className="hidden w-[400px] shrink-0 border-l border-[#1a212c] bg-[#0d121a] lg:block">
            <SideChatPanel
              frames={frames}
              onHighlightFrames={handleHighlightFrames}
              onSelectFrameById={handleSelectFrameById}
              onClose={() => setChatOpen(false)}
            />
          </aside>
        )}
      </div>

      <UploadClipModal open={uploadOpen} onClose={() => setUploadOpen(false)} onSubmit={handleCustomUpload} />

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
