"use client";
import { memo } from "react";
import { BaseEdge, getBezierPath, type EdgeProps } from "@xyflow/react";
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

/** More traffic, more particles (log scale so 100 rps and 100k rps are both readable). */
export function particleCount(rps: number): number {
  if (rps < 0.5) return 0;
  return Math.max(1, Math.min(7, Math.ceil(Math.log10(rps + 1) * 1.4)));
}

function FlowEdgeViewImpl(props: EdgeProps<FlowEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected } = props;
  const { result, reducedMotion } = useSim();
  const m = result.edges[id];
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const band: LatencyBand = m?.band ?? "idle";
  const color = BAND_COLOR[band];
  const count = m ? particleCount(m.rps) : 0;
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
          strokeDasharray: m?.async || band === "idle" ? "5 5" : undefined,
        }}
      />
      {!reducedMotion &&
        Array.from({ length: count }, (_, i) => (
          <circle key={`${dur.toFixed(2)}-${count}-${i}`} r={band === "red" ? 3.2 : 2.6} fill={color} className="flow-particle">
            <animateMotion dur={`${dur}s`} begin={`${(-i * dur) / count}s`} repeatCount="indefinite" path={path} />
          </circle>
        ))}
      {m && m.rps >= 0.5 && (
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
