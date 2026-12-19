"use client";
import { shortFaults } from "@/engine/faults";
import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { SPECS } from "@/engine/catalog";
import type { NodeStatus, SimNode } from "@/engine/types";
import { fmtDuration, fmtMs, fmtPct, fmtRps } from "@/lib/format";
import type { ArchNode } from "@/lib/graph";
import { KindIcon } from "./KindIcon";
import { useSim } from "./SimContext";

export const STATUS_COLOR: Record<NodeStatus, string> = {
  idle: "var(--color-dim)",
  healthy: "var(--color-ok)",
  warm: "var(--color-ok)",
  hot: "var(--color-warn)",
  overloaded: "var(--color-bad)",
  down: "var(--color-bad)",
};

export const STATUS_TEXT: Record<NodeStatus, string> = {
  idle: "No traffic",
  healthy: "Healthy",
  warm: "Busy",
  hot: "Near capacity",
  overloaded: "Overloaded",
  down: "Offline",
};

export function configSummary(n: Pick<SimNode, "kind" | "config">): string {
  const c = n.config as never as Record<string, never>;
  switch (n.kind) {
    case "client":
      return `${fmtRps(c.rps)} rps, ${Math.round(c.readRatio * 100)}% reads`;
    case "cdn":
      return `${Math.round(c.hitRate * 100)}% served at edge`;
    case "gateway":
      return c.rateLimit ? `Limit ${fmtRps(c.limitRps)} rps` : "No rate limit";
    case "lb":
      return c.algorithm === "least_conn" ? "Least connections" : "Round-robin";
    case "app":
      return `${pool(c)}${c.calls === "parallel" ? ", calls all in parallel" : c.calls === "sequential" ? ", calls all in turn" : ""}`;
    case "worker":
      return pool(c);
    case "queue":
      return c.deadLetter ? `Dead-letter, ${c.brokers} brokers` : `${c.brokers} brokers`;
    case "cache":
      return `${Math.round(c.hitRate * 100)}% hits, TTL ${fmtDuration(c.ttlSec)}`;
    case "db_primary":
      return `${c.tier}${c.standby ? " with standby" : ", no standby"}`;
    case "db_replica":
      return `${c.tier} read replica`;
    case "object_storage":
      return `${fmtRps(c.storedGb)} GB stored`;
    case "nosql":
      return `${c.shards} shards × ${c.replication} copies`;
    case "external":
      return `${fmtMs(c.latencyMs)}, ${c.quotaRps > 0 ? `quota ${fmtRps(c.quotaRps)}/s` : "no quota"}`;
    case "geo":
      return c.mode === "failover" ? "Failover between regions" : "Active-active regions";
    case "realtime":
      return `${c.instances} × ${c.tier}, ${fmtRps(c.fanout)} recipients/msg`;
    case "search":
      return `${c.nodes} nodes, ${c.shards} shards × ${1 + Number(c.replicas)}`;
  }
}

function pool(c: Record<string, never>): string {
  return c.autoscale ? `${c.instances}–${c.maxInstances} × ${c.tier}, autoscaled` : `${c.instances} × ${c.tier}`;
}

function ArchNodeViewImpl({ id, data, selected }: NodeProps<ArchNode>) {
  const { result, highlight } = useSim();
  const m = result.nodes[id];
  const spec = SPECS[data.kind];
  const status: NodeStatus = m?.status ?? "idle";
  const color = STATUS_COLOR[status];
  const faults = data.down ? [] : shortFaults(data.faults);
  const isBottleneck = result.summary.bottleneckId === id && (status === "hot" || status === "overloaded");

  return (
    <div
      className={`arch-node ${selected ? "is-selected" : ""} ${data.down ? "is-down" : ""} ${faults.length ? "is-faulted" : ""} ${highlight.has(id) ? "is-highlighted" : ""}`}
      style={{ ["--status" as string]: color }}
      aria-label={`${data.label}: ${STATUS_TEXT[status]}`}
    >
      {data.kind !== "client" && <Handle type="target" position={Position.Left} />}
      <div className="arch-node__head">
        <span className="arch-node__icon">
          <KindIcon kind={data.kind} />
        </span>
        <span className="arch-node__title">{data.label}</span>
        {data.spike && <span className="arch-node__badge">5×</span>}
      </div>
      <div className="arch-node__sub">{configSummary(data)}</div>
      {faults.length > 0 && (
        <div className="arch-node__faults" title={`Injected: ${faults.join(", ")}`}>
          <svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden="true">
            <path d="M13 2L5 13h6l-1 9 8-11h-6z" />
          </svg>
          <span>{faults.join(", ")}</span>
        </div>
      )}
      {m && (
        <div className="arch-node__stats">
          {data.down ? (
            <span className="arch-node__offline">Offline</span>
          ) : (
            <>
              <span title="Arrivals">{fmtRps(m.inRps)} rps</span>
              {m.queue ? (
                <span title="Consumer lag">lag {fmtDuration(m.queue.lagSec)}</span>
              ) : data.kind === "client" ? (
                <span title="End-to-end p99">p99 {fmtMs(m.e2eP99Ms)}</span>
              ) : (
                <span title="Time spent in this component, p99">p99 {fmtMs(m.p99Ms)}</span>
              )}
            </>
          )}
        </div>
      )}
      {m && !spec.managed && !data.down && (
        <div className="arch-node__meter" title={`Utilisation ${fmtPct(m.demand, 0)}`}>
          <span style={{ width: `${Math.min(100, m.demand * 100)}%` }} />
        </div>
      )}
      {m && data.kind === "client" && !data.down && m.failRate > 0.0005 && (
        <div className="arch-node__alert">{fmtPct(m.failRate)} failing</div>
      )}
      {m && m.droppedRps > 0.5 && <div className="arch-node__alert">Dropping {fmtRps(m.droppedRps)} rps</div>}
      {isBottleneck && !m?.droppedRps && <div className="arch-node__tag">Bottleneck</div>}
      {data.kind !== "object_storage" && data.kind !== "db_replica" && data.kind !== "nosql" && data.kind !== "external" && data.kind !== "search" && (
        <Handle type="source" position={Position.Right} />
      )}
    </div>
  );
}

export const ArchNodeView = memo(ArchNodeViewImpl);
