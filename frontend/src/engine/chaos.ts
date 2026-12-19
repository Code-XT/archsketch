/**
 * Game days and load tests: faults and traffic that change over simulated time,
 * graded against the design's SLO, plus a blast-radius sweep. Pure and
 * deterministic; runs in the analysis worker.
 */
import { internallyRedundant } from "./audit";
import { SPECS } from "./catalog";
import { DEFAULT_SLO, withoutChaos } from "./faults";
import { emptyState, simulate, stepState, timeoutShare } from "./simulate";
import type { EdgeFaults, NodeFaults, SimGraph, SimNode, SimResult, Slo } from "./types";

// ---- Model -------------------------------------------------------------------------

export type ChaosAction =
  | { type: "outage"; nodeId: string }
  | { type: "node"; nodeId: string; faults: NodeFaults }
  | { type: "edge"; edgeId: string; faults: EdgeFaults }
  /** One availability zone of three fails: redundant components lose a third, the rest go down. */
  | { type: "zone" }
  /** Autoscalers cannot change pool sizes. */
  | { type: "freeze" }
  /** Extra traffic on top of the scenario's shape (reconnect storms, bot attacks). */
  | { type: "traffic"; multiplier: number };

export interface ChaosEvent {
  id: string;
  label: string;
  atSec: number;
  durationSec: number;
  /** After the fault ends, numeric faults fade out linearly over this long (a cache warming up). */
  recoverSec?: number;
  action: ChaosAction;
}

export type TrafficShape =
  | { kind: "steady"; level: number }
  /** Up from `from` to `to`, hold, and back down over the same time. */
  | { kind: "ramp"; from: number; to: number; upSec: number; holdSec: number }
  /** Linear from `from` to `to` over the whole run (finding the breaking point). */
  | { kind: "climb"; from: number; to: number }
  | { kind: "wave"; low: number; high: number; periodSec: number };

export interface Scenario {
  id: string;
  name: string;
  /** What happens, in one or two sentences. */
  summary: string;
  durationSec: number;
  traffic: TrafficShape;
  events: ChaosEvent[];
}

/** How long a Multi-AZ database takes to fail over to its standby. */
export const FAILOVER_SEC = 60;

export function trafficAt(shape: TrafficShape, t: number, durationSec: number): number {
  switch (shape.kind) {
    case "steady":
      return shape.level;
    case "climb":
      return shape.from + (shape.to - shape.from) * Math.min(1, Math.max(0, t / Math.max(1, durationSec)));
    case "ramp": {
      const { from, to, upSec, holdSec } = shape;
      if (t < upSec) return from + ((to - from) * t) / upSec;
      if (t < upSec + holdSec) return to;
      const down = (t - upSec - holdSec) / upSec;
      return down >= 1 ? from : to - (to - from) * down;
    }
    case "wave":
      return shape.low + ((shape.high - shape.low) * (1 - Math.cos((2 * Math.PI * t) / shape.periodSec))) / 2;
  }
}

/** 1 while the event is on, fading to 0 over its recovery, 0 otherwise. */
export function intensityAt(e: ChaosEvent, t: number): number {
  if (t < e.atSec) return 0;
  const end = e.atSec + e.durationSec;
  if (t < end) return 1;
  if (e.recoverSec && t < end + e.recoverSec) return 1 - (t - end) / e.recoverSec;
  return 0;
}

const scaleFaults = (f: NodeFaults, k: number): NodeFaults => {
  const out: NodeFaults = {};
  for (const [key, v] of Object.entries(f) as [keyof NodeFaults, number | boolean][]) {
    if (typeof v === "boolean") {
      if (k >= 1) (out as Record<string, unknown>)[key] = v;
    } else if (key === "slowdown") out.slowdown = 1 + (v - 1) * k;
    else (out as Record<string, unknown>)[key] = v * k;
  }
  return out;
};

export function mergeNodeFaults(a: NodeFaults | undefined, b: NodeFaults): NodeFaults {
  const out: NodeFaults = { ...a };
  for (const [key, v] of Object.entries(b) as [keyof NodeFaults, number | boolean][]) {
    const cur = out[key];
    (out as Record<string, unknown>)[key] = typeof v === "boolean" ? v || cur === true : Math.max(Number(cur ?? 0), v);
  }
  return out;
}

/** Faults a zone outage causes `n`, `sinceSec` after it began. */
export function zoneImpact(n: SimNode, sinceSec: number): { down?: boolean; faults?: NodeFaults } {
  // Managed services (CDN, gateways, load balancers, storage, third parties) span zones.
  if (n.kind === "client" || SPECS[n.kind].managed) return {};
  // A Multi-AZ database is unavailable while it fails over to the standby.
  if (n.kind === "db_primary" && n.config.standby) return sinceSec < FAILOVER_SEC ? { down: true } : {};
  // Spread over three zones: a third of the capacity goes. Otherwise it lived in the lost zone.
  return internallyRedundant(n) ? { faults: { capacityLoss: 1 / 3 } } : { down: true };
}

/** The design as it is `t` seconds into the scenario. */
export function graphAt(base: SimGraph, s: Scenario, t: number): SimGraph {
  const g = withoutChaos(base);
  const nodes = new Map(g.nodes.map((n) => [n.id, { ...n } as SimNode]));
  const edges = new Map(g.edges.map((e) => [e.id, { ...e }]));
  let multiplier = trafficAt(s.traffic, t, s.durationSec);
  let frozen = false;
  for (const e of s.events) {
    const k = intensityAt(e, t);
    if (k <= 0) continue;
    const a = e.action;
    switch (a.type) {
      case "outage": {
        const n = nodes.get(a.nodeId);
        if (n && k >= 1) n.down = true;
        break;
      }
      case "node": {
        const n = nodes.get(a.nodeId);
        if (n) n.faults = mergeNodeFaults(n.faults, scaleFaults(a.faults, k));
        break;
      }
      case "edge": {
        const ed = edges.get(a.edgeId);
        if (!ed) break;
        const f: EdgeFaults = { ...ed.faults };
        if (a.faults.cut && k >= 1) f.cut = true;
        if (a.faults.latencyMs) f.latencyMs = Math.max(f.latencyMs ?? 0, a.faults.latencyMs * k);
        if (a.faults.lossRate) f.lossRate = Math.max(f.lossRate ?? 0, a.faults.lossRate * k);
        ed.faults = f;
        break;
      }
      case "zone":
        if (k < 1) break;
        for (const n of nodes.values()) {
          const z = zoneImpact(n, t - e.atSec);
          if (z.down) n.down = true;
          if (z.faults) n.faults = mergeNodeFaults(n.faults, z.faults);
        }
        break;
      case "freeze":
        if (k >= 1) frozen = true;
        break;
      case "traffic":
        multiplier *= 1 + (a.multiplier - 1) * k;
        break;
    }
  }
  return {
    ...g,
    nodes: g.nodes.map((n) => nodes.get(n.id)!),
    edges: g.edges.map((e) => edges.get(e.id)!),
    chaos: { trafficMultiplier: multiplier, scalingFrozen: frozen || undefined },
  };
}

// ---- Running -----------------------------------------------------------------------

export interface Tick {
  t: number;
  multiplier: number;
  offeredRps: number;
  successRate: number;
  p50Ms: number;
  p99Ms: number;
  /** Share of requests slower than the SLO's latency target. */
  slowShare: number;
  /** Events active at this moment. */
  active: string[];
  inSlo: boolean;
  /** Full state for replaying on the canvas. */
  result: SimResult;
}

export interface Verdict {
  slo: Slo;
  pass: boolean;
  /** Share of all requests in the run that succeeded. */
  availability: number;
  /** Share of all requests faster than the latency target. */
  fastShare: number;
  /** Error budget used: 1 = exactly the SLO's allowance. */
  availabilityBurn: number;
  latencyBurn: number;
  failedRequests: number;
  secondsOutOfSlo: number;
  /** First moment the SLO was breached, and the traffic level then. */
  firstBreach: { t: number; multiplier: number; rps: number } | null;
  worst: { t: number; successRate: number; p99Ms: number };
  /**
   * Time from the end of the last fault until the system stayed within the SLO:
   * 0 if it never left it, null if it had not recovered by the end of the run.
   */
  recoverySec: number | null;
}

export interface ScenarioRun {
  scenario: Scenario;
  dtSec: number;
  ticks: Tick[];
  verdict: Verdict;
}

export const MAX_TICKS = 240;

export function stepFor(durationSec: number): number {
  return Math.max(5, Math.ceil(durationSec / MAX_TICKS / 5) * 5);
}

export function runScenario(base: SimGraph, scenario: Scenario): ScenarioRun {
  const slo = base.slo ?? DEFAULT_SLO;
  const dt = stepFor(scenario.durationSec);
  let state = emptyState();
  const ticks: Tick[] = [];
  for (let t = 0; t <= scenario.durationSec + 1e-9; t += dt) {
    const g = graphAt(base, scenario, t);
    const result = simulate(g, state);
    const s = result.summary;
    const slowShare = s.offeredRps > 0 ? timeoutShare(s.p50Ms, Math.max(0, s.p99Ms - s.p50Ms), slo.p99Ms) : 0;
    ticks.push({
      t,
      multiplier: g.chaos?.trafficMultiplier ?? 1,
      offeredRps: s.offeredRps,
      successRate: s.successRate,
      p50Ms: s.p50Ms,
      p99Ms: s.p99Ms,
      slowShare,
      active: scenario.events.filter((e) => intensityAt(e, t) > 0).map((e) => e.id),
      inSlo: s.successRate >= slo.availability && s.p99Ms <= slo.p99Ms,
      result,
    });
    state = stepState(g, state, result, dt);
  }
  return { scenario, dtSec: dt, ticks, verdict: grade(scenario, ticks, dt, slo) };
}

export function grade(scenario: Scenario, ticks: Tick[], dt: number, slo: Slo): Verdict {
  let total = 0;
  let ok = 0;
  let fast = 0;
  let out = 0;
  for (const k of ticks) {
    const n = k.offeredRps * dt;
    total += n;
    ok += n * k.successRate;
    fast += n * (1 - k.slowShare);
    if (!k.inSlo) out += dt;
  }
  const availability = total > 0 ? ok / total : 1;
  const fastShare = total > 0 ? fast / total : 1;
  const availabilityBurn = (1 - availability) / (1 - slo.availability);
  const latencyBurn = (1 - fastShare) / 0.01;
  const first = ticks.find((k) => !k.inSlo);
  const worst = ticks.reduce((a, k) => (k.successRate < a.successRate || (k.successRate === a.successRate && k.p99Ms > a.p99Ms) ? k : a), ticks[0]);
  const faultsEnd = Math.max(0, ...scenario.events.map((e) => e.atSec + e.durationSec + (e.recoverSec ?? 0)));
  let lastBad = -1;
  ticks.forEach((k, i) => !k.inSlo && (lastBad = i));
  let recoverySec: number | null = 0;
  if (lastBad === ticks.length - 1) recoverySec = null;
  else if (lastBad >= 0) recoverySec = Math.max(0, ticks[lastBad + 1].t - faultsEnd);
  return {
    slo,
    pass: availabilityBurn <= 1 && latencyBurn <= 1,
    availability,
    fastShare,
    availabilityBurn,
    latencyBurn,
    failedRequests: total - ok,
    secondsOutOfSlo: out,
    firstBreach: first ? { t: first.t, multiplier: first.multiplier, rps: first.offeredRps } : null,
    worst: { t: worst.t, successRate: worst.successRate, p99Ms: worst.p99Ms },
    recoverySec,
  };
}

// ---- Blast radius ------------------------------------------------------------------

export interface Blast {
  nodeId: string;
  /** Share of requests lost when this component is down (0–1). */
  successLoss: number;
  p99Ms: number;
  /** Still within the SLO with it down. */
  withinSlo: boolean;
}

/** Breaks every component in turn (on the clean design) and ranks the damage. */
export function blastRadius(base: SimGraph): { baseline: SimResult; blasts: Blast[]; zone: Blast } {
  const g = withoutChaos(base);
  const slo = base.slo ?? DEFAULT_SLO;
  const baseline = simulate(g);
  const b0 = baseline.summary.successRate;
  const probe = (graph: SimGraph, nodeId: string): Blast => {
    const s = simulate(graph).summary;
    return {
      nodeId,
      successLoss: Math.max(0, b0 - s.successRate),
      p99Ms: s.p99Ms,
      withinSlo: s.successRate >= slo.availability && s.p99Ms <= slo.p99Ms,
    };
  };
  const blasts = g.nodes
    .filter((n) => n.kind !== "client")
    .map((n) => probe({ ...g, nodes: g.nodes.map((m) => (m.id === n.id ? ({ ...m, down: true } as SimNode) : m)) }, n.id))
    .sort((a, b) => b.successLoss - a.successLoss || b.p99Ms - a.p99Ms);
  const zoneScenario: Scenario = {
    id: "zone-probe",
    name: "",
    summary: "",
    durationSec: FAILOVER_SEC,
    traffic: { kind: "steady", level: 1 },
    events: [{ id: "z", label: "", atSec: 0, durationSec: FAILOVER_SEC * 2, action: { type: "zone" } }],
  };
  // After failover: the state the system settles into without the zone.
  const zone = probe(graphAt(g, zoneScenario, FAILOVER_SEC), "zone");
  return { baseline, blasts, zone };
}
