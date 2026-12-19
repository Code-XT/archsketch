"use client";
import { shortFaults } from "@/engine/faults";
import { memo } from "react";
import { BaseEdge, getBezierPath, useViewportStore, type EdgeProps } from "@xyflow/react";
import type { LatencyBand } from "@/engine/types";
import { fmtMs, fmtRps } from "@/lib/format";
import type { FlowEdge } from "@/lib/graph";
import { useSim } from "./SimContext";

export const BAND_COLOR: Record<LatencyBand, string> = {
  idle: "var(--color-rule-strong)",
  green: "var(--color-ok)",
  amber: "var(--color-warn)",
  red: "var(--color-bad)",
};

/** Particle travel time: fast when the path behind this edge is quick, sluggish when it is not. */
export function particleDuration(latencyMs: number, band: LatencyBand): number {
  const base = 0.9 + Math.min(latencyMs, 3000) / 90;
  return Math.min(band === "red" ? 6 : 4, Math.max(0.9, base));
}

/** Particles drawn across the whole canvas at most; SVG motion is not free. */
export const PARTICLE_BUDGET = 240;
/** Below these zoom levels particles and labels are too small to read, so they are skipped. */
const MIN_PARTICLE_ZOOM = 0.45;
const MIN_LABEL_ZOOM = 0.55;

/** More traffic, more particles (log scale so 100 rps and 100k rps are both readable). */
export function particleCount(rps: number): number {
  if (rps < 0.5) return 0;
  return Math.max(1, Math.min(7, Math.ceil(Math.log10(rps + 1) * 1.4)));
}

function FlowEdgeViewImpl(props: EdgeProps<FlowEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected, data } = props;
  const faults = shortFaults(data?.faults);
  const cut = Boolean(data?.faults?.cut);
  const { result, reducedMotion, particleScale } = useSim();
  // Boolean selectors: edges re-render only when a zoom threshold is crossed, not on every pan.
  const showParticles = useViewportStore((s) => s.transform[2] >= MIN_PARTICLE_ZOOM);
  const showLabel = useViewportStore((s) => s.transform[2] >= MIN_LABEL_ZOOM);
  const m = result.edges[id];
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const band: LatencyBand = m?.band ?? "idle";
  const color = BAND_COLOR[band];
  const wanted = m ? particleCount(m.rps) : 0;
  const count = showParticles && wanted > 0 ? Math.max(1, Math.round(wanted * particleScale)) : 0;
  const dur = m ? particleDuration(m.latencyMs, band) : 2;

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        interactionWidth={18}
        style={{
          stroke: color,
          strokeWidth: selected ? 2.6 : 1.6,
          strokeOpacity: band === "idle" ? 0.7 : 0.55,
          strokeDasharray: cut ? "2 6" : m?.async || band === "idle" ? "5 5" : undefined,
        }}
      />
      {faults.length > 0 && (
        <g transform={`translate(${labelX}, ${labelY + 11})`} className="flow-fault">
          <title>{`Injected: ${faults.join(", ")}`}</title>
          {cut ? (
            <g className="flow-fault__cut">
              <circle r={8} />
              <path d="M-3.5 -3.5L3.5 3.5M3.5 -3.5L-3.5 3.5" />
            </g>
          ) : (
            <text textAnchor="middle">{faults.join(", ")}</text>
          )}
        </g>
      )}
      {!reducedMotion &&
        Array.from({ length: count }, (_, i) => (
          <circle key={`${dur.toFixed(2)}-${count}-${i}`} r={band === "red" ? 3.2 : 2.6} fill={color} className="flow-particle">
            <animateMotion dur={`${dur}s`} begin={`${(-i * dur) / count}s`} repeatCount="indefinite" path={path} />
          </circle>
        ))}
      {m && m.rps >= 0.5 && (showLabel || selected) && (
        <g transform={`translate(${labelX}, ${labelY - 9})`} className="flow-label">
          <text textAnchor="middle">
            {fmtRps(m.rps)} rps{selected ? `, ${fmtMs(m.latencyMs)}` : ""}
          </text>
        </g>
      )}
    </>
  );
}

export const FlowEdgeView = memo(FlowEdgeViewImpl);
