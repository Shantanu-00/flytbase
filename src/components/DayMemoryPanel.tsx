"use client";

import { useMemo } from "react";
import { Brain } from "lucide-react";
import { entityTag } from "@/lib/agent/entity-tags";
import { getZone, isZoneId } from "@/lib/site/site-plan";
import { formatShortSimTime, operationalDay } from "@/lib/video/telemetry";
import type {
  AlertDTO,
  EntitySightingDTO,
  FrameDTO,
  MissionDTO,
} from "./types";

const zoneName = (z: string) => (isZoneId(z) ? getZone(z).name : z);

const SEVERITY_TEXT: Record<string, string> = {
  CRITICAL: "text-red-300",
  HIGH: "text-orange-300",
  MEDIUM: "text-amber-300",
  INFO: "text-cyan-300",
};

/**
 * What the agent remembers across patrols, grouped by operational day (06:00 → 06:00).
 * Built entirely from persisted data, so it is identical after a reload and clears only on Reset.
 */
export function DayMemoryPanel({
  missions,
  entities,
  frames,
  alerts,
  onHighlightFrames,
}: {
  missions: MissionDTO[];
  entities: EntitySightingDTO[];
  frames: FrameDTO[];
  alerts: AlertDTO[];
  onHighlightFrames: (frameIds: number[], label: string) => void;
}) {
  const days = useMemo(() => {
    const dayKeys = new Set<string>([
      ...missions.map((m) => operationalDay(m.startedAtSim)),
      ...entities.map((e) => e.simulatedDate),
    ]);
    return [...dayKeys].sort().reverse().map((day) => {
      const dayMissions = missions
        .filter((m) => operationalDay(m.startedAtSim) === day)
        .sort((a, b) => a.startedAtSim.localeCompare(b.startedAtSim));
      const missionById = new Map(dayMissions.map((m) => [m.id, m]));
      const dayEntities = entities
        .filter((e) => e.simulatedDate === day && /^[a-z]+-\d{8}-\d+$/.test(e.entityKey))
        .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt))
        .map((e) => {
          const entityFrames = frames.filter((f) =>
            f.objects.some((o) => o.entityKey === e.entityKey),
          );
          const best = [...entityFrames].sort((a, b) => {
            const ca = a.objects.find((o) => o.entityKey === e.entityKey)?.confidence ?? 0;
            const cb = b.objects.find((o) => o.entityKey === e.entityKey)?.confidence ?? 0;
            return cb - ca;
          })[0];
          return {
            e,
            tag: entityTag(e.entityKey),
            thumb: best?.thumbnailDataUrl ?? null,
            frameIds: entityFrames.map((f) => f.id),
            visits: e.missionIds
              .map((id) => missionById.get(id))
              .filter((m): m is MissionDTO => Boolean(m)),
          };
        });
      const dayAlerts = alerts
        .filter((a) => missionById.has(a.missionId))
        .sort((a, b) => a.simulatedTimestamp.localeCompare(b.simulatedTimestamp));
      return { day, dayMissions, dayEntities, dayAlerts };
    });
  }, [missions, entities, frames, alerts]);

  return (
    <section className="rounded border border-[#1c2330] bg-[#11161e] p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
          <Brain className="h-3.5 w-3.5 text-slate-400" />
          Day memory
        </div>
        <span className="font-mono text-[10px] text-slate-500">
          cross-patrol · persists until Reset · new day starts 06:00
        </span>
      </div>

      {days.length === 0 ? (
        <p className="py-4 text-center text-xs text-slate-500">
          Nothing remembered yet. Every patrol — demo or upload — adds to the same day memory.
        </p>
      ) : (
        <div className="space-y-4">
          {days.map(({ day, dayMissions, dayEntities, dayAlerts }) => (
            <div key={day}>
              <div className="mb-1.5 font-mono text-[11px] text-slate-300">
                Operational day {day} <span className="text-slate-500">· 06:00 → 06:00 next day</span>
              </div>

              <div className="mb-2 flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                {dayMissions.map((m, i) => {
                  const n = dayAlerts.filter((a) => a.missionId === m.id).length;
                  return (
                    <span key={m.id} className="flex items-center gap-1.5">
                      {i > 0 && <span className="text-slate-600">→</span>}
                      <span className={`rounded border px-1.5 py-0.5 ${n > 0 ? "border-red-500/40 text-red-200" : "border-[#232c3b] text-slate-300"}`}>
                        {formatShortSimTime(m.startedAtSim).slice(0, 5)} {zoneName(m.zone)}
                        {n > 0 ? ` ⚠${n}` : ""}
                      </span>
                    </span>
                  );
                })}
              </div>

              <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                {dayEntities.map(({ e, tag, thumb, frameIds, visits }) => (
                  <button
                    key={e.entityKey}
                    type="button"
                    onClick={() => onHighlightFrames(frameIds, `${tag} ${e.displayLabel}`)}
                    className="flex gap-2 rounded border border-[#1c2330] bg-[#0a0e14] p-1.5 text-left hover:border-cyan-500/50"
                  >
                    {thumb ? (
                      <img src={thumb} alt="" className="h-12 w-20 shrink-0 rounded-sm object-cover" />
                    ) : (
                      <div className="h-12 w-20 shrink-0 rounded-sm bg-[#141b26]" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-[11px] text-slate-100">
                          <span className="mr-1 font-mono text-cyan-300">{tag}</span>
                          {e.displayLabel}
                        </span>
                        <span
                          className={`shrink-0 rounded px-1 font-mono text-[9px] ${visits.length > 1 ? "bg-amber-900/50 text-amber-200" : "bg-[#141b26] text-slate-400"}`}
                        >
                          {visits.length} patrol{visits.length === 1 ? "" : "s"}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400">
                        {visits.map((m) => `${formatShortSimTime(m.startedAtSim).slice(0, 5)} ${zoneName(m.zone)}`).join(" → ")}
                      </div>
                      <div className="font-mono text-[9px] text-slate-600">
                        {e.sightingCount} frames · {e.entityKey}
                      </div>
                    </div>
                  </button>
                ))}
              </div>

              {dayAlerts.length > 0 && (
                <div className="mt-2 space-y-0.5 font-mono text-[10px]">
                  {dayAlerts.map((a) => (
                    <div key={a.id} className="truncate text-slate-400">
                      <span className={SEVERITY_TEXT[a.severity] ?? "text-slate-300"}>[{a.severity}]</span>{" "}
                      {formatShortSimTime(a.simulatedTimestamp)} {zoneName(a.zone)} — {a.title}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
