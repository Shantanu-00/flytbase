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

  const SEVERITY_PILL: Record<string, string> = {
    CRITICAL: "bg-red-500 text-white",
    HIGH: "bg-orange-500 text-white",
    MEDIUM: "bg-amber-400/90 text-black",
    INFO: "bg-slate-600 text-white",
  };
  const prettyDay = (d: string) =>
    new Date(`${d}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });

  return (
    <section>
      {days.length === 0 ? (
        <p className="py-6 text-center text-slate-500">
          Nothing remembered yet. Every patrol, demo or upload, adds to the same day memory.
        </p>
      ) : (
        <div className="space-y-6">
          {days.map(({ day, dayMissions, dayEntities, dayAlerts }) => (
            <div key={day} className="space-y-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Brain className="h-4 w-4 text-slate-500" />
                  <span className="font-medium text-slate-100">{prettyDay(day)}</span>
                  <span className="text-[12px] text-slate-500">operational day, 06:00 to 06:00</span>
                </div>
                <span className="text-[12px] text-slate-500">Kept across patrols until Reset</span>
              </div>

              {/* Patrol timeline */}
              <ol className="flex flex-wrap items-center gap-y-2">
                {dayMissions.map((m, i) => {
                  const n = dayAlerts.filter((a) => a.missionId === m.id).length;
                  return (
                    <li key={m.id} className="flex items-center">
                      {i > 0 && <span className="mx-2 h-px w-6 bg-[#2a3442]" />}
                      <span className={`flex items-center gap-2 rounded-md border px-2.5 py-1.5 ${n > 0 ? "border-red-500/30 bg-red-500/5" : "border-[#1a212c] bg-[#0b0f15]"}`}>
                        <span className={`h-1.5 w-1.5 rounded-full ${n > 0 ? "bg-red-400" : "bg-emerald-400"}`} />
                        <span className="font-mono text-[12px] text-slate-300">{formatShortSimTime(m.startedAtSim).slice(0, 5)}</span>
                        <span className="text-slate-200">{zoneName(m.zone)}</span>
                        {n > 0 && <span className="text-[12px] text-red-300">{n} alert{n === 1 ? "" : "s"}</span>}
                      </span>
                    </li>
                  );
                })}
              </ol>

              {/* Known subjects */}
              <div>
                <div className="mb-2 text-[12px] text-slate-500">Known subjects ({dayEntities.length})</div>
                <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                  {dayEntities.map(({ e, tag, thumb, frameIds, visits }) => (
                    <button
                      key={e.entityKey}
                      type="button"
                      onClick={() => onHighlightFrames(frameIds, `${tag} · ${e.displayLabel}`)}
                      className="flex gap-3 rounded-lg border border-[#1a212c] bg-[#0b0f15] p-2 text-left transition-colors hover:border-[#2e3848]"
                    >
                      {thumb ? (
                        <img src={thumb} alt="" className="h-16 w-28 shrink-0 rounded-md object-cover" />
                      ) : (
                        <div className="h-16 w-28 shrink-0 rounded-md bg-[#141b26]" />
                      )}
                      <div className="min-w-0 flex-1 py-0.5">
                        <div className="flex items-center gap-2">
                          <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-cyan-300">{tag}</span>
                          <span className="truncate font-medium text-slate-100">{e.displayLabel}</span>
                        </div>
                        <div className="mt-1 truncate text-[12px] text-slate-400">
                          {visits.map((m) => `${formatShortSimTime(m.startedAtSim).slice(0, 5)} ${zoneName(m.zone)}`).join("  →  ")}
                        </div>
                        <div className="mt-1 flex items-center gap-2 text-[11px]">
                          <span className={visits.length > 1 ? "text-amber-300" : "text-slate-500"}>
                            Seen in {visits.length} patrol{visits.length === 1 ? "" : "s"}
                          </span>
                          <span className="text-slate-600">·</span>
                          <span className="text-slate-500">{e.sightingCount} frames</span>
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              {dayAlerts.length > 0 && (
                <div>
                  <div className="mb-2 text-[12px] text-slate-500">Alerts this day</div>
                  <ul className="divide-y divide-[#1a212c] rounded-lg border border-[#1a212c]">
                    {dayAlerts.map((a) => (
                      <li key={a.id} className="flex items-center gap-3 px-3 py-2">
                        <span className={`w-[68px] shrink-0 rounded px-1.5 py-0.5 text-center text-[11px] font-semibold ${SEVERITY_PILL[a.severity] ?? SEVERITY_PILL.INFO}`}>
                          {a.severity}
                        </span>
                        <span className="w-16 shrink-0 font-mono text-[12px] text-slate-400">{formatShortSimTime(a.simulatedTimestamp)}</span>
                        <span className="min-w-0 flex-1 truncate text-slate-200">{a.title}</span>
                        <span className="shrink-0 text-[12px] text-slate-500">{zoneName(a.zone)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
