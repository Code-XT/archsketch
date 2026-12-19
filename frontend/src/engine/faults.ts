/**
 * The chaos catalogue: every fault the simulator can inject, where it applies,
 * its range, and how it changes a component before simulation.
 */
import { SPECS } from "./catalog";
import type { EdgeFaults, GlobalChaos, NodeFaults, NodeKind, SimEdge, SimGraph, SimNode, Slo } from "./types";

export type FaultCategory = "infrastructure" | "network" | "application" | "data" | "dependency";

export const CATEGORY_LABEL: Record<FaultCategory, string> = {
  infrastructure: "Infrastructure",
  network: "Network",
  application: "Application",
  data: "Data",
  dependency: "Dependency",
};

interface Base<K extends string> {
  key: K;
  category: FaultCategory;
  /** What the fault is, in the user's words. */
  label: string;
  /** What it does in the model. */
  help: string;
}
export type NumberFault<K extends string> = Base<K> & {
  type: "number";
  min: number;
  max: number;
  step: number;
  /** Value set when the fault is switched on. */
  initial: number;
  unit: "pct" | "ms" | "x" | "count";
};
export type BoolFault<K extends string> = Base<K> & { type: "bool" };
export type FaultDef<K extends string = string> = NumberFault<K> | BoolFault<K>;

/** Components that run on servers we size (so they can lose instances). */
const POOLED: NodeKind[] = ["app", "worker", "realtime", "search", "db_primary", "db_replica", "cache", "queue", "nosql"];

export const NODE_FAULTS: (FaultDef<keyof NodeFaults> & { kinds: NodeKind[] })[] = [
  {
    key: "capacityLoss",
    category: "infrastructure",
    label: "Lose instances",
    help: "Share of the servers gone (crashed hosts, a lost zone). What is left takes all the traffic.",
    type: "number",
    min: 0.05,
    max: 0.9,
    step: 0.05,
    initial: 0.5,
    unit: "pct",
    kinds: POOLED,
  },
  {
    key: "slowdown",
    category: "infrastructure",
    label: "Starved CPU / slow disk",
    help: "Every request takes N× longer, so it also holds a server N× longer and capacity drops.",
    type: "number",
    min: 1.5,
    max: 20,
    step: 0.5,
    initial: 3,
    unit: "x",
    kinds: [...POOLED, "cdn", "gateway", "lb", "object_storage"],
  },
  {
    key: "errorRate",
    category: "application",
    label: "Bad deploy (errors)",
    help: "This share of requests fails with a 5xx after being processed.",
    type: "number",
    min: 0.01,
    max: 1,
    step: 0.01,
    initial: 0.2,
    unit: "pct",
    kinds: ["app", "realtime", "gateway", "search"],
  },
  {
    key: "pauseMs",
    category: "application",
    label: "GC / stop-the-world pauses",
    help: "Periodic stalls: the slowest requests wait this much longer.",
    type: "number",
    min: 50,
    max: 5000,
    step: 50,
    initial: 400,
    unit: "ms",
    kinds: ["app", "worker", "realtime", "search", "db_primary", "db_replica", "nosql", "cache", "queue"],
  },
  {
    key: "retryStorm",
    category: "application",
    label: "Clients retry failures",
    help: "Each failed request is sent again up to N times, adding load exactly when the system is struggling.",
    type: "number",
    min: 1,
    max: 5,
    step: 1,
    initial: 3,
    unit: "count",
    kinds: ["client"],
  },
  {
    key: "hitRateLoss",
    category: "data",
    label: "Cache flushed / cold",
    help: "This share of the hit rate is gone, so those reads fall through to what is behind.",
    type: "number",
    min: 0.1,
    max: 1,
    step: 0.05,
    initial: 1,
    unit: "pct",
    kinds: ["cache", "cdn"],
  },
  {
    key: "replicaLag",
    category: "data",
    label: "Replication lag",
    help: "The replica is too far behind to serve reads; they go to other replicas or the primary.",
    type: "bool",
    kinds: ["db_replica"],
  },
  {
    key: "readOnly",
    category: "data",
    label: "Disk full (read-only)",
    help: "Writes are rejected; reads still work.",
    type: "bool",
    kinds: ["db_primary", "nosql", "queue"],
  },
  {
    key: "hotKey",
    category: "data",
    label: "Hot key",
    help: "This share of the traffic piles onto one shard, which then limits the whole store.",
    type: "number",
    min: 0.1,
    max: 0.95,
    step: 0.05,
    initial: 0.6,
    unit: "pct",
    kinds: ["nosql"],
  },
  {
    key: "poisonRate",
    category: "data",
    label: "Poison messages",
    help: "This share of messages fails processing every time and goes to the dead-letter queue (or is lost).",
    type: "number",
    min: 0.01,
    max: 1,
    step: 0.01,
    initial: 0.1,
    unit: "pct",
    kinds: ["worker"],
  },
  {
    key: "errorRate",
    category: "dependency",
    label: "Brownout (errors)",
    help: "The provider fails this share of calls; your retries multiply the calls you make.",
    type: "number",
    min: 0.01,
    max: 1,
    step: 0.01,
    initial: 0.3,
    unit: "pct",
    kinds: ["external"],
  },
  {
    key: "slowdown",
    category: "dependency",
    label: "Slow responses",
    help: "The provider answers N× slower than usual.",
    type: "number",
    min: 1.5,
    max: 20,
    step: 0.5,
    initial: 4,
    unit: "x",
    kinds: ["external"],
  },
  {
    key: "quotaCut",
    category: "dependency",
    label: "Rate limit tightened",
    help: "This share of your quota is taken away; calls over it are rejected and retried.",
    type: "number",
    min: 0.1,
    max: 0.95,
    step: 0.05,
    initial: 0.5,
    unit: "pct",
    kinds: ["external"],
  },
];

export const EDGE_FAULTS: FaultDef<keyof EdgeFaults>[] = [
  {
    key: "cut",
    category: "network",
    label: "Partition (cut the link)",
    help: "Nothing gets through. Callers with another healthy target use it; the rest time out.",
    type: "bool",
  },
  {
    key: "latencyMs",
    category: "network",
    label: "Added latency",
    help: "Every call over this link takes this much longer (a congested or long route).",
    type: "number",
    min: 10,
    max: 5000,
    step: 10,
    initial: 200,
    unit: "ms",
  },
  {
    key: "lossRate",
    category: "network",
    label: "Packet loss",
    help: "Lost packets are re-sent after a 200 ms timeout; with heavy loss some calls fail.",
    type: "number",
    min: 0.01,
    max: 0.5,
    step: 0.01,
    initial: 0.05,
    unit: "pct",
  },
];

/** Network timeout a caller waits on a partitioned link when it has no timeout of its own. */
export const PARTITION_WAIT_MS = 3000;
/** TCP retransmission timeout used for packet loss. */
export const RETRANSMIT_MS = 200;

export const DEFAULT_SLO: Slo = { availability: 0.999, p99Ms: 500 };

export function faultsFor(kind: NodeKind) {
  return NODE_FAULTS.filter((f) => f.kinds.includes(kind));
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Valid faults for `kind` from untrusted input; undefined when none are active. */
export function sanitizeNodeFaults(kind: NodeKind, raw: unknown): NodeFaults | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const out: Record<string, number | boolean> = {};
  for (const def of faultsFor(kind)) {
    const v = r[def.key];
    if (def.type === "bool") {
      if (v === true) out[def.key] = true;
    } else if (finite(v) && v > 0 && !(def.unit === "x" && v <= 1)) out[def.key] = clamp(v, def.unit === "x" ? 1 : 0, def.max);
  }
  return Object.keys(out).length ? (out as NodeFaults) : undefined;
}

export function sanitizeEdgeFaults(raw: unknown): EdgeFaults | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const out: EdgeFaults = {};
  if (r.cut === true) out.cut = true;
  if (finite(r.latencyMs) && r.latencyMs > 0) out.latencyMs = clamp(r.latencyMs, 0, 5000);
  if (finite(r.lossRate) && r.lossRate > 0) out.lossRate = clamp(r.lossRate, 0, 0.5);
  return Object.keys(out).length ? out : undefined;
}

export function sanitizeChaos(raw: unknown): GlobalChaos | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const out: GlobalChaos = {};
  if (finite(r.trafficMultiplier) && Math.abs(r.trafficMultiplier - 1) > 1e-9) out.trafficMultiplier = clamp(r.trafficMultiplier, 0.1, 20);
  if (r.scalingFrozen === true) out.scalingFrozen = true;
  return Object.keys(out).length ? out : undefined;
}

export function sanitizeSlo(raw: unknown): Slo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (!finite(r.availability) || !finite(r.p99Ms)) return undefined;
  return { availability: clamp(r.availability, 0.9, 0.99999), p99Ms: clamp(r.p99Ms, 10, 60000) };
}

export const hasNodeFaults = (n: SimNode) => Boolean(n.faults && Object.keys(n.faults).length);
export const hasEdgeFaults = (e: SimEdge) => Boolean(e.faults && Object.keys(e.faults).length);

/** True if anything in the graph is broken on purpose. */
export function chaosActive(g: SimGraph): boolean {
  return Boolean(
    g.chaos?.trafficMultiplier ||
      g.chaos?.scalingFrozen ||
      g.nodes.some((n) => n.down || n.spike || hasNodeFaults(n)) ||
      g.edges.some(hasEdgeFaults),
  );
}

/** The graph with every fault, outage, spike and global event removed. */
export function withoutChaos(g: SimGraph): SimGraph {
  return {
    ...g,
    chaos: undefined,
    nodes: g.nodes.map((n) => ({ ...n, down: undefined, spike: undefined, faults: undefined }) as SimNode),
    edges: g.edges.map((e) => ({ ...e, faults: undefined })),
  };
}

/**
 * Bakes faults that are really a change of configuration into the config the
 * engine reads (hot keys, provider brownouts, quota cuts, poison messages, cold
 * caches). Capacity, slowdown, errors and pauses are applied by the simulator.
 */
export function effectiveNode(n: SimNode): SimNode {
  const f = n.faults;
  if (!f) return n;
  switch (n.kind) {
    case "nosql":
      return f.hotKey ? ({ ...n, config: { ...n.config, hotKeySkew: Math.max(n.config.hotKeySkew, f.hotKey) } } as SimNode) : n;
    case "external": {
      const c = n.config;
      return {
        ...n,
        config: {
          ...c,
          errorRate: 1 - (1 - c.errorRate) * (1 - (f.errorRate ?? 0)),
          latencyMs: c.latencyMs * Math.max(1, f.slowdown ?? 1),
          quotaRps: c.quotaRps > 0 && f.quotaCut ? Math.max(0.1, c.quotaRps * (1 - f.quotaCut)) : c.quotaRps,
        },
      } as SimNode;
    }
    case "worker":
      return f.poisonRate
        ? ({ ...n, config: { ...n.config, failureRate: 1 - (1 - n.config.failureRate) * (1 - f.poisonRate) } } as SimNode)
        : n;
    case "cache":
    case "cdn":
      return f.hitRateLoss ? ({ ...n, config: { ...n.config, hitRate: n.config.hitRate * (1 - f.hitRateLoss) } } as SimNode) : n;
    default:
      return n;
  }
}

/** Servers left after lost instances (whole servers, at least one while any remain). */
export function faultedServers(n: SimNode, servers: number): number {
  const loss = n.faults?.capacityLoss ?? 0;
  if (!Number.isFinite(servers) || loss <= 0 || servers <= 0) return servers;
  return Math.max(1, Math.floor(servers * (1 - loss) + 1e-9));
}

/** Short description of the active faults on a component, for node plates and lists. */
export function describeNodeFaults(n: SimNode): string[] {
  if (!n.faults) return [];
  const out: string[] = [];
  for (const def of faultsFor(n.kind)) {
    const v = n.faults[def.key];
    if (v === undefined || v === false) continue;
    out.push(def.type === "bool" ? def.label : `${def.label}: ${fmtFault(def, v as number)}`);
  }
  return out;
}

export function describeEdgeFaults(e: SimEdge): string[] {
  if (!e.faults) return [];
  const out: string[] = [];
  for (const def of EDGE_FAULTS) {
    const v = e.faults[def.key];
    if (v === undefined || v === false) continue;
    out.push(def.type === "bool" ? def.label : `${def.label}: ${fmtFault(def, v as number)}`);
  }
  return out;
}

export function fmtFault(def: FaultDef, v: number): string {
  if (def.type === "bool") return "on";
  switch (def.unit) {
    case "pct":
      return `${Math.round(v * 100)}%`;
    case "ms":
      return `+${Math.round(v)} ms`;
    case "x":
      return `${+v.toFixed(1)}× slower`;
    default:
      return `${Math.round(v)}×`;
  }
}

/** Which kinds can be partially faulted at all (for hiding empty menus). */
export const FAULTABLE_KINDS = new Set(NODE_FAULTS.flatMap((f) => f.kinds));
export const kindTitle = (k: NodeKind) => SPECS[k].title;

const SHORT: Record<string, (v: number) => string> = {
  capacityLoss: (v) => `−${Math.round(v * 100)}% instances`,
  slowdown: (v) => `${+v.toFixed(1)}× slower`,
  errorRate: (v) => `${Math.round(v * 100)}% errors`,
  pauseMs: (v) => `+${Math.round(v)} ms pauses`,
  hitRateLoss: (v) => (v >= 0.999 ? "cache cold" : `−${Math.round(v * 100)}% hit rate`),
  replicaLag: () => "lagging",
  readOnly: () => "read-only",
  hotKey: (v) => `hot key ${Math.round(v * 100)}%`,
  poisonRate: (v) => `${Math.round(v * 100)}% poison`,
  quotaCut: (v) => `quota −${Math.round(v * 100)}%`,
  retryStorm: (v) => `retries ×${Math.round(v)}`,
  cut: () => "cut",
  latencyMs: (v) => `+${Math.round(v)} ms`,
  lossRate: (v) => `${Math.round(v * 100)}% loss`,
};

/** Tight labels for node plates and connection labels, e.g. "20% errors · +400 ms pauses". */
export function shortFaults(faults: NodeFaults | EdgeFaults | undefined): string[] {
  if (!faults) return [];
  return Object.entries(faults)
    .filter(([, v]) => v !== undefined && v !== false)
    .map(([k, v]) => SHORT[k]?.(typeof v === "number" ? v : 1) ?? k);
}
