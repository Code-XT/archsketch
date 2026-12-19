/**
 * Derived answers about a design, built from repeated simulation:
 * how much more traffic it survives (headroom), how it behaves as load rises
 * (load curve), what each review fix would change (fix previews), and a
 * plain-language summary with the most useful next step (insight).
 *
 * Everything here uses steady-state simulation (no queue backlog), so results
 * depend only on the graph and are cheap to cache by graph.
 */
import { hasEdgeFaults, hasNodeFaults, shortFaults } from "./faults";
import type { AuditReport, Finding, Severity } from "./audit";
import { applyPatch, type GraphFix } from "./patch";
import { LATENCY_AMBER_MS, simulate } from "./simulate";
import type { SimGraph, SimResult } from "./types";

/** A design "breaks" when fewer than this share of requests succeed... */
export const BREAK_SUCCESS = 0.99;
/** ...or when the slowest 1% of requests take longer than this. */
export const BREAK_P99_MS = 1000;
/** Headroom is searched up to this multiple of today's traffic. */
export const MAX_MULTIPLIER = 10;

/** The graph with every client's traffic multiplied by `m` (spikes included). */
export function scaleLoad(graph: SimGraph, m: number): SimGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((n) => (n.kind === "client" ? { ...n, config: { ...n.config, rps: n.config.rps * m } } : n)),
  };
}

const broken = (r: SimResult) => r.summary.successRate < BREAK_SUCCESS || r.summary.p99Ms > BREAK_P99_MS;

export interface Headroom {
  /** Multiple of today's traffic at which the design breaks; null if it holds past MAX_MULTIPLIER. */
  breaksAt: number | null;
  /** Total client traffic today (req/s). */
  todayRps: number;
  /** Component that gives out first, at the breaking point. */
  limitId: string | null;
  /** Why it counts as broken there. */
  reason: "failures" | "latency" | null;
  /** Fails even at a sliver of today's traffic: the cause is an outage or fault, not load. */
  anyLoad?: boolean;
}

/**
 * Finds the traffic multiple where the design starts failing (success below 99%
 * or p99 above 1 s) by bisection on a log scale. Already broken today gives a
 * multiple below 1.
 */
export function headroom(graph: SimGraph): Headroom {
  const today = simulate(graph);
  const todayRps = today.summary.offeredRps;
  if (todayRps <= 0) return { breaksAt: null, todayRps, limitId: null, reason: null };
  const at = (m: number) => simulate(scaleLoad(graph, m));
  let lo: number;
  let hi: number;
  if (broken(today)) {
    lo = 0.01;
    hi = 1;
    if (broken(at(lo))) return { ...describe(graph, lo, todayRps), anyLoad: true };
  } else {
    if (!broken(at(MAX_MULTIPLIER))) return { breaksAt: null, todayRps, limitId: null, reason: null };
    lo = 1;
    hi = MAX_MULTIPLIER;
  }
  // 14 halvings of a log range: better than 1% precision.
  for (let i = 0; i < 14; i++) {
    const mid = Math.sqrt(lo * hi);
    if (broken(at(mid))) hi = mid;
    else lo = mid;
  }
  return describe(graph, hi, todayRps);
}

function describe(graph: SimGraph, m: number, todayRps: number): Headroom {
  const r = simulate(scaleLoad(graph, m));
  return {
    breaksAt: m,
    todayRps,
    limitId: r.summary.bottleneckId,
    reason: r.summary.successRate < BREAK_SUCCESS ? "failures" : "latency",
  };
}

export interface CurvePoint {
  multiplier: number;
  rps: number;
  successRate: number;
  p50Ms: number;
  p99Ms: number;
}

/** Success and latency as traffic rises from a tenth of today's to `max` times it. */
export function loadCurve(graph: SimGraph, max = 3, steps = 24): CurvePoint[] {
  const points: CurvePoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const m = 0.1 + ((max - 0.1) * i) / steps;
    const r = simulate(scaleLoad(graph, m));
    points.push({ multiplier: m, rps: r.summary.offeredRps, successRate: r.summary.successRate, p50Ms: r.summary.p50Ms, p99Ms: r.summary.p99Ms });
  }
  return points;
}

export interface FixPreview {
  successBefore: number;
  successAfter: number;
  p99Before: number;
  p99After: number;
  costBefore: number;
  costAfter: number;
  /** Headroom multiple before and after (null = holds past MAX_MULTIPLIER). */
  headroomBefore?: number | null;
  headroomAfter?: number | null;
}

/** What applying `fix` would change, in steady state. */
export function previewFix(graph: SimGraph, fix: GraphFix, before: SimResult = simulate(graph)): FixPreview {
  const after = simulate(applyPatch(graph, fix.ops));
  return {
    successBefore: before.summary.successRate,
    successAfter: after.summary.successRate,
    p99Before: before.summary.p99Ms,
    p99After: after.summary.p99Ms,
    costBefore: before.cost.total,
    costAfter: after.cost.total,
  };
}

const SEVERITY_RANK: Record<Severity, number> = { critical: 3, warning: 2, info: 1 };

/** How much a fix helps right now: failures removed matter most, then tail latency. */
export function fixBenefit(p: FixPreview): number {
  const success = (p.successAfter - p.successBefore) * 100; // percentage points
  const p99 = p.p99Before > 0 ? (p.p99Before - p.p99After) / p.p99Before : 0;
  return success * 10 + p99 * 5;
}

export interface Insight {
  tone: "empty" | "good" | "warn" | "bad";
  /** One sentence on what is happening. */
  headline: string;
  /** The most useful next step, if the review has one. */
  next?: { finding: Finding; preview: FixPreview };
}

const pct = (f: number, digits = 0) => `${(f * 100).toFixed(digits)}%`;
const rps = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : `${Math.round(n)}`);
export const fmtMultiple = (m: number) => (m >= 10 ? `${Math.round(m)}×` : m >= 2 ? `${m.toFixed(1)}×` : `${m.toFixed(2)}×`);

/**
 * Plain-language state of the design plus the best fix. `previews` maps finding
 * ids to their previews; the next step prefers the most severe finding whose fix
 * measurably helps, and otherwise the most severe fixable one.
 */
export function insight(
  graph: SimGraph,
  result: SimResult,
  room: Headroom | null,
  audit: AuditReport | null,
  previews: Record<string, FixPreview>,
): Insight {
  const label = (id: string | null) => graph.nodes.find((n) => n.id === id)?.label ?? "A component";
  const next = pickNext(audit, previews);
  if (graph.nodes.length === 0) return { tone: "empty", headline: "Empty canvas. Add Client Traffic from the left, then the components it calls." };
  if (!graph.nodes.some((n) => n.kind === "client"))
    return { tone: "empty", headline: "Nothing sends requests yet. Add Client Traffic and connect it to your entry point.", next };
  const s = result.summary;
  const connected = graph.nodes.some((n) => n.kind === "client" && graph.edges.some((e) => e.source === n.id));
  if (s.offeredRps <= 0 || !connected)
    return { tone: "empty", headline: "No traffic is flowing. Connect Client Traffic to a component, or bring it back online.", next };

  const down = graph.nodes.filter((n) => n.down && n.kind !== "client");
  const bn = s.bottleneckId ? result.nodes[s.bottleneckId] : undefined;
  const failing = 1 - s.successRate;
  if (failing > 1 - BREAK_SUCCESS) {
    // Name injected faults before blaming load: a bad deploy fails requests at any traffic level.
    const injected = [
      ...graph.nodes.filter((n) => !n.down && hasNodeFaults(n)).map((n) => `${n.label} (${shortFaults(n.faults).join(", ")})`),
      ...graph.edges.filter((e) => hasEdgeFaults(e)).map((e) => `${label(e.source)} → ${label(e.target)} (${shortFaults(e.faults).join(", ")})`),
    ];
    const why = down.length
      ? `${down.map((n) => n.label).join(", ")} ${down.length > 1 ? "are" : "is"} offline`
      : bn && bn.demand >= 1
        ? `${label(s.bottleneckId)} is overloaded at ${pct(bn.demand)} of its capacity`
        : injected.length
          ? `injected fault${injected.length > 1 ? "s" : ""} on ${injected.slice(0, 2).join(" and ")}${injected.length > 2 ? ` and ${injected.length - 2} more` : ""}`
          : bn
            ? `${label(s.bottleneckId)} is the weakest link at ${pct(bn.demand)} of its capacity`
            : "requests are being dropped";
    return { tone: "bad", headline: `${pct(failing, failing < 0.1 ? 1 : 0)} of requests fail: ${why}.`, next };
  }
  const growing = Object.values(result.nodes).find(
    (m) => m.queue && m.queue.growthRps > 0.5 && !(graph.nodes.find((n) => n.id === m.id) as { config?: { deadLetter?: boolean } })?.config?.deadLetter,
  );
  if (growing)
    return {
      tone: "warn",
      headline: `${label(growing.id)} is falling behind: its backlog grows by ${rps(growing.queue!.growthRps)} messages a second.`,
      next,
    };
  if (s.p99Ms > BREAK_P99_MS)
    return { tone: "bad", headline: `Requests succeed but are slow: the slowest 1% take ${(s.p99Ms / 1000).toFixed(1)} s.`, next };
  if (bn && bn.demand > 0.85)
    return {
      tone: "warn",
      headline: `${label(s.bottleneckId)} is near its limit at ${pct(bn.demand)}, so a small spike will push it over.`,
      next,
    };
  const holds =
    room && room.breaksAt !== null
      ? `holds up to ${fmtMultiple(room.breaksAt)} today's traffic, then ${label(room.limitId)} gives out`
      : `holds more than ${MAX_MULTIPLIER}× today's traffic`;
  if (s.p99Ms > LATENCY_AMBER_MS)
    return {
      tone: "warn",
      headline: `Works at ${rps(s.offeredRps)} req/s, but the slowest 1% take ${Math.round(s.p99Ms)} ms. It ${holds}.`,
      next,
    };
  return { tone: down.length ? "warn" : "good", headline: `${down.length ? "Coping with an outage" : "Healthy"} at ${rps(s.offeredRps)} req/s and ${holds}.`, next };
}

function pickNext(audit: AuditReport | null, previews: Record<string, FixPreview>): Insight["next"] {
  if (!audit) return undefined;
  const fixable = audit.findings.filter((f) => f.fix && previews[f.id]);
  if (!fixable.length) return undefined;
  const scored = fixable.map((f) => ({ f, p: previews[f.id], b: fixBenefit(previews[f.id]) }));
  // Never recommend a fix that makes things measurably worse.
  const safe = scored.filter((x) => x.p.successAfter >= x.p.successBefore - 1e-4 && x.p.p99After <= x.p.p99Before * 1.05 + 1);
  if (!safe.length) return undefined;
  const helping = safe.filter((x) => x.b > 0.5);
  const pool = helping.length ? helping : safe;
  pool.sort((a, b) => SEVERITY_RANK[b.f.severity] - SEVERITY_RANK[a.f.severity] || b.b - a.b);
  return { finding: pool[0].f, preview: pool[0].p };
}

export interface DesignAnalysis {
  headroom: Headroom;
  curve: CurvePoint[];
  /** Steady-state review, used for the recommended next step. */
  audit: AuditReport;
  /** Preview per finding id, for every finding with a fix. */
  previews: Record<string, FixPreview>;
}

/** Everything derived from the graph alone: run off the main thread, it is ~100 simulations. */
export function analyzeDesign(graph: SimGraph, auditFn: (g: SimGraph, r: SimResult) => AuditReport): DesignAnalysis {
  const steady = simulate(graph);
  const audit = auditFn(graph, steady);
  const previews: Record<string, FixPreview> = {};
  for (const f of audit.findings) if (f.fix) previews[f.id] = previewFix(graph, f.fix, steady);
  return { headroom: headroom(graph), curve: loadCurve(graph), audit, previews };
}
