"use client";

import {
  SITE,
  SITE_ZONES,
  ZONE_IDS,
  zoneCenter,
  type ZoneId,
} from "@/lib/site/site-plan";

interface SitePlanMapProps {
  /** Zone the drone is currently over (pulsing marker). */
  activeZone?: ZoneId | null;
  /** Selected zone in picker mode. */
  selectedZone?: ZoneId | null;
  onSelectZone?: (zone: ZoneId) => void;
  /** Per-zone counters shown as badges. */
  alertCounts?: Partial<Record<string, number>>;
  frameCounts?: Partial<Record<string, number>>;
  className?: string;
}

const ZONE_FILL: Record<ZoneId, string> = {
  MAIN_GATE: "#0e7490",
  GARAGE: "#1d4ed8",
  PARKING: "#475569",
  WAREHOUSE: "#334155",
  LOADING_DOCK: "#4d7c0f",
  PERIMETER_NORTH: "#7c2d12",
};

export function SitePlanMap({
  activeZone,
  selectedZone,
  onSelectZone,
  alertCounts,
  frameCounts,
  className,
}: SitePlanMapProps) {
  const interactive = Boolean(onSelectZone);

  return (
    <svg
      viewBox={`0 0 ${SITE.widthM} ${SITE.heightM}`}
      className={className ?? "w-full"}
      role={interactive ? "listbox" : "img"}
      aria-label={`${SITE.name} site plan`}
    >
      {/* ground + perimeter fence */}
      <rect x={0} y={0} width={SITE.widthM} height={SITE.heightM} fill="#0a0e14" />
      <rect
        x={8}
        y={6}
        width={SITE.widthM - 16}
        height={SITE.heightM - 12}
        fill="none"
        stroke="#475569"
        strokeWidth={1.5}
        strokeDasharray="5 3"
      />
      {/* service road */}
      <polyline
        points={SITE.road.map(([x, y]) => `${x},${y}`).join(" ")}
        fill="none"
        stroke="#1e293b"
        strokeWidth={12}
        strokeLinejoin="round"
      />
      <polyline
        points={SITE.road.map(([x, y]) => `${x},${y}`).join(" ")}
        fill="none"
        stroke="#334155"
        strokeWidth={0.8}
        strokeDasharray="4 4"
      />

      {ZONE_IDS.map((id) => {
        const z = SITE_ZONES[id];
        const { x, y, w, h } = z.rect;
        const isSelected = selectedZone === id;
        const isActive = activeZone === id;
        const alerts = alertCounts?.[id] ?? 0;
        const framesHere = frameCounts?.[id] ?? 0;
        const restricted = z.security.restrictedHours;
        return (
          <g
            key={id}
            role={interactive ? "option" : undefined}
            aria-selected={interactive ? isSelected : undefined}
            onClick={interactive ? () => onSelectZone?.(id) : undefined}
            className={interactive ? "cursor-pointer" : undefined}
          >
            <title>
              {`${z.name} — ${z.description}${restricted ? ` · restricted ${restricted.start}:00–${restricted.end}:00` : ""}${z.security.loiterWatch ? " · loiter-watch" : ""}`}
            </title>
            <rect
              x={x}
              y={y}
              width={w}
              height={h}
              rx={3}
              fill={alerts > 0 ? "#ef4444" : isSelected || isActive ? "#22d3ee" : interactive ? ZONE_FILL[id] : "#64748b"}
              fillOpacity={alerts > 0 ? 0.12 : isSelected || isActive ? 0.18 : interactive ? 0.22 : framesHere > 0 ? 0.16 : 0.08}
              stroke={
                alerts > 0 ? "#f87171" : isSelected ? "#22d3ee" : isActive ? "#67e8f9" : "#2a3442"
              }
              strokeWidth={alerts > 0 || isSelected || isActive ? 1.5 : 1}
              className={interactive ? "hover:brightness-150" : undefined}
            />
            <text
              x={x + 5}
              y={y + 13}
              fontSize={h < 30 ? 9 : 10}
              fill="#e2e8f0"
              fontFamily="ui-sans-serif, system-ui"
              fontWeight={600}
            >
              {z.name}
            </text>
            {h >= 40 && (
              <text x={x + 5} y={y + 24} fontSize={7} fill="#64748b" fontFamily="ui-sans-serif, system-ui">
                {restricted
                  ? restricted.start === 0 && restricted.end === 24
                    ? "Restricted"
                    : `Restricted ${String(restricted.start).padStart(2, "0")}–${String(restricted.end).padStart(2, "0")}`
                  : z.security.loiterWatch
                    ? "Loiter watch"
                    : ""}
              </text>
            )}
            {framesHere > 0 && h >= 30 && (
              <text
                x={x + 5}
                y={y + h - 5}
                fontSize={7}
                fill="#94a3b8"
                fontFamily="ui-sans-serif, system-ui"
              >
                {framesHere} frames
              </text>
            )}
            {alerts > 0 && (
              <g>
                <circle cx={x + w - 8} cy={y + 8} r={6} fill="#ef4444" />
                <text x={x + w - 8} y={y + 10.5} fontSize={7.5} textAnchor="middle" fill="#fff" fontWeight={700} fontFamily="ui-sans-serif, system-ui">
                  {alerts}
                </text>
              </g>
            )}
          </g>
        );
      })}

      {activeZone && (
        <g pointerEvents="none">
          <circle
            cx={zoneCenter(activeZone).x}
            cy={zoneCenter(activeZone).y}
            r={9}
            fill="none"
            stroke="#22d3ee"
            strokeWidth={1.5}
          >
            <animate attributeName="r" values="5;13;5" dur="2s" repeatCount="indefinite" />
            <animate attributeName="opacity" values="1;0.2;1" dur="2s" repeatCount="indefinite" />
          </circle>
          <circle cx={zoneCenter(activeZone).x} cy={zoneCenter(activeZone).y} r={3.5} fill="#22d3ee" />
        </g>
      )}

      {/* dock pad + north arrow */}
      <g pointerEvents="none" fontFamily="ui-monospace, monospace">
        <rect x={262} y={214} width={22} height={22} rx={2} fill="none" stroke="#22d3ee" strokeOpacity={0.6} />
        <text x={273} y={228} fontSize={6.5} textAnchor="middle" fill="#67e8f9">DOCK</text>
        <text x={SITE.widthM - 18} y={SITE.heightM - 14} fontSize={8} fill="#64748b" textAnchor="middle">N↑</text>
      </g>
    </svg>
  );
}
