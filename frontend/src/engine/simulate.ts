/**
 * Deterministic steady-state traffic simulator.
 *
 * 1. Flows (req/s per class) are pushed from client nodes through the graph in
 *    topological order. Each node is an M/M/c station: it serves up to its
 *    capacity and drops the excess, then routes what it served to its children
 *    according to its kind (CDN offload, cache-aside, read/write splitting...).
 * 2. A backward pass composes end-to-end latency and failure probability:
 *    E2E(n) = own(n) + Σ fraction · E2E(child) over synchronous routes.
 * 3. Queues are async boundaries: producers only see the enqueue latency, and
 *    consumers pull at their own capacity while backlog is integrated over
 *    simulated time by `stepState`.
 *
 * Same graph + same state → same result. No randomness, no clocks.
 */
import { AUTOSCALE_TARGET, connectionsPerInstance, hotShardShare, SPECS, serversFor, serviceMsFor } from "./catalog";
import { AVG_TO_PEAK, estimateCost } from "./cost";
import { effectiveNode, faultedServers, hasEdgeFaults, hasNodeFaults, PARTITION_WAIT_MS, RETRANSMIT_MS } from "./faults";
import { expQuantile, mmcWait } from "./queueing";
import {
  FLOW_CLASSES,
  type ClassVec,
  type EdgeMetrics,
  type FlowClass,
  type LatencyBand,
  type NodeMetrics,
  type NodeStatus,
  type SimGraph,
  type SimNode,
  type SimResult,
  type SimState,
} from "./types";

export const SPIKE_MULTIPLIER = 5;
/** Utilisation ceiling used for latency maths so waits stay finite at saturation. */
const RHO_MAX = 0.995;
/** Pull consumers never queue internally; waiting happens in the broker. */
const PULL_RHO_MAX = 0.85;
export const LATENCY_GREEN_MS = 50;
export const LATENCY_AMBER_MS = 250;

interface Route {
  target: string;
  edgeId: string;
  /** Fraction of this node's served class-`from` traffic sent along the edge. */
  fraction: number;
  from: FlowClass;
  /** Class of the traffic as seen by the target. */
  to: FlowClass;
  /** Async boundary: contributes load downstream but not upstream latency/failure. */
  detached: boolean;
  /** Called concurrently with the node's other parallel routes: the slowest one sets the latency. */
  parallel?: boolean;
  /** Every request makes this call (fan-out), so its failures compound with the other calls'. */
  fanout?: boolean;
  /** Circuit breaker open: only probe calls go through, the rest fail fast. */
  tripped?: boolean;
  /** Extra network latency on this route (users served from a far-away region). */
  extraMs?: number;
  /** Network partition: the call never arrives and the caller waits for its timeout. */
  cut?: boolean;
}

/** Share of calls an open circuit breaker still lets through to test recovery. */
export const BREAKER_PROBE = 0.05;
/** A breaker opens when the dependency fails more than this share of calls. */
export const BREAKER_THRESHOLD = 0.5;

interface Child {
  node: SimNode;
  edgeId: string;
  /** The link to this child is partitioned. */
  cut?: boolean;
}

/** A child that can take traffic over its link: running and reachable. */
const reachable = (c: Child) => !c.node.down && !c.cut;
/** A replica that can serve reads: reachable and not lagging. */
const readable = (c: Child) => reachable(c) && !c.node.faults?.replicaLag;

/** Servers a node has after lost instances. */
export function nodeServers(node: SimNode): number {
  return faultedServers(node, serversFor(node));
}
/** Service time after a slowdown fault. */
export function nodeServiceMs(node: SimNode, cls: FlowClass): number {
  return serviceMsFor(node, cls) * Math.max(1, node.faults?.slowdown ?? 1);
}

const zero = (): ClassVec => ({ read: 0, write: 0, async: 0, repl: 0 });
const sum = (v: ClassVec) => v.read + v.write + v.async + v.repl;

export function emptyState(): SimState {
  return { backlog: {} };
}

/** Effective cache hit rate: short TTLs expire hot keys before they are reused. */
export function effectiveHitRate(hitRate: number, ttlSec: number): number {
  return Math.max(0, Math.min(1, hitRate * (ttlSec / (ttlSec + 5))));
}

/** Offered load (req/s) of a client node, including the flash-sale spike. */
export function clientRps(node: SimNode, multiplier = 1): number {
  if (node.kind !== "client" || node.down) return 0;
  return node.config.rps * (node.spike ? SPIKE_MULTIPLIER : 1) * multiplier;
}

/** Max requests/s a node can serve for a given class (Infinity for managed services). */
export function capacityRps(node: SimNode, cls: FlowClass = "read"): number {
  const c = nodeServers(node);
  if (!Number.isFinite(c)) return Infinity;
  const s = nodeServiceMs(node, cls);
  return s > 0 ? c / (s / 1000) : Infinity;
}

/** Removes self-loops, duplicates and dangling edges; returns cycle-closing edges separately. */
export function normalizeGraph(graph: SimGraph) {
  const byId = new Map<string, SimNode>();
  for (const n of graph.nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const seen = new Set<string>();
  const edges = graph.edges.filter((e) => {
    const key = `${e.source}->${e.target}`;
    if (e.source === e.target || !byId.has(e.source) || !byId.has(e.target) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Iterative DFS to find back edges (cycle closers). Visit order follows node order: deterministic.
  const out = new Map<string, typeof edges>();
  for (const id of byId.keys()) out.set(id, []);
  for (const e of edges) out.get(e.source)!.push(e);
  const color = new Map<string, 0 | 1 | 2>();
  const cycleEdges = new Set<string>();
  for (const root of byId.keys()) {
    if (color.get(root)) continue;
    const stack: { id: string; i: number }[] = [{ id: root, i: 0 }];
    color.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const list = out.get(top.id)!;
      if (top.i >= list.length) {
        color.set(top.id, 2);
        stack.pop();
        continue;
      }
      const e = list[top.i++];
      const c = color.get(e.target) ?? 0;
      if (c === 1) cycleEdges.add(e.id);
      else if (c === 0) {
        color.set(e.target, 1);
        stack.push({ id: e.target, i: 0 });
      }
    }
  }
  const dag = edges.filter((e) => !cycleEdges.has(e.id));

  // Kahn's algorithm, stable on original node order.
  const indeg = new Map<string, number>();
  for (const id of byId.keys()) indeg.set(id, 0);
  for (const e of dag) indeg.set(e.target, indeg.get(e.target)! + 1);
  const order: string[] = [];
  const ready = [...byId.keys()].filter((id) => indeg.get(id) === 0);
  while (ready.length) {
    const id = ready.shift()!;
    order.push(id);
    for (const e of dag) {
      if (e.source !== id) continue;
      const d = indeg.get(e.target)! - 1;
      indeg.set(e.target, d);
      if (d === 0) ready.push(e.target);
    }
  }

  const children = new Map<string, Child[]>();
  for (const id of byId.keys()) children.set(id, []);
  for (const e of dag) children.get(e.source)!.push({ node: byId.get(e.target)!, edgeId: e.id, cut: e.faults?.cut === true });

  return { byId, edges: dag, order, children, cycleEdges: [...cycleEdges] };
}

/** Prefer healthy targets; if every target is down, traffic still goes there (and fails). */
function live(list: Child[]): Child[] {
  const up = list.filter(reachable);
  return up.length ? up : list;
}

function splitEqual(list: Child[]): { child: Child; w: number }[] {
  return list.map((child) => ({ child, w: 1 / list.length }));
}

function splitByCapacity(list: Child[], cls: FlowClass): { child: Child; w: number }[] {
  const caps = list.map((c) => capacityRps(c.node, cls));
  if (caps.some((c) => !Number.isFinite(c)) || caps.every((c) => c <= 0)) return splitEqual(list);
  const total = caps.reduce((a, b) => a + b, 0);
  return list.map((child, i) => ({ child, w: caps[i] / total }));
}

function classify(children: Child[]) {
  const of = (pred: (n: SimNode) => boolean) => children.filter((c) => pred(c.node));
  return {
    caches: of((n) => n.kind === "cache"),
    primaries: of((n) => n.kind === "db_primary"),
    replicas: of((n) => n.kind === "db_replica"),
    queues: of((n) => n.kind === "queue" && !n.config.deadLetter),
    dlqs: of((n) => n.kind === "queue" && n.config.deadLetter),
    blobs: of((n) => n.kind === "object_storage"),
    nosqls: of((n) => n.kind === "nosql"),
    searches: of((n) => n.kind === "search"),
    /** Downstream services and third-party APIs. */
    others: of(
      (n) => !["cache", "db_primary", "db_replica", "queue", "object_storage", "client", "nosql", "search"].includes(n.kind),
    ),
  };
}

/** Read path to the database tier: live replicas (by capacity) → primary → dead replicas. */
function dbReadTargets(primaries: Child[], replicas: Child[]) {
  const upReplicas = replicas.filter(readable);
  if (upReplicas.length) return splitByCapacity(upReplicas, "read");
  if (primaries.length) return splitEqual(live(primaries));
  if (replicas.length) return splitEqual(replicas);
  return [];
}

type Weighted = { child: Child; w: number }[];

/** Merges independent targets (one per datastore) so each gets an equal share. */
function spread(groups: Weighted[]): Weighted {
  const used = groups.filter((g) => g.length);
  return used.flatMap((g) => g.map(({ child, w }) => ({ child, w: w / used.length })));
}

/** Read misses: the relational tier (replicas → primary) and each NoSQL store, equally. */
function storeReadTargets(g: ReturnType<typeof classify>): Weighted {
  return spread([dbReadTargets(g.primaries, g.replicas), ...g.nosqls.map((c) => [{ child: c, w: 1 }])]);
}

const isStore = (n: SimNode) => n.kind === "db_primary" || n.kind === "db_replica" || n.kind === "nosql";

function cacheHit(node: SimNode): number {
  return node.kind === "cache" ? effectiveHitRate(node.config.hitRate, node.config.ttlSec) : 0;
}

/** Builds the routing table of a node. `lost` accumulates messages dropped for lack of a DLQ. */
function routeNode(
  node: SimNode,
  children: Child[],
  lost: { rps: number },
  served: ClassVec,
  childrenOf: (id: string) => Child[],
): Route[] {
  const routes: Route[] = [];
  const add = (
    targets: { child: Child; w: number }[],
    from: FlowClass,
    fraction: number,
    to: FlowClass = from,
    detached = false,
    parallel = false,
    fanout = false,
  ) => {
    if (fraction <= 0) return;
    for (const { child, w } of targets)
      routes.push({ target: child.node.id, edgeId: child.edgeId, fraction: fraction * w, from, to, detached, parallel, fanout });
  };
  if (!children.length) {
    if (node.kind === "worker") lost.rps += sum(served) * node.config.failureRate;
    return routes;
  }

  switch (node.kind) {
    case "client":
    case "gateway":
      for (const cls of FLOW_CLASSES) add(splitEqual(live(children)), cls, 1);
      break;
    case "realtime": {
      // A pub/sub backplane (Redis or a queue) sees every message; other services split them.
      const backplane = children.filter((c) => c.node.kind === "cache" || c.node.kind === "queue");
      const rest = children.filter((c) => !backplane.includes(c));
      for (const cls of FLOW_CLASSES) {
        for (const b of backplane) add([{ child: b, w: 1 }], cls, 1, "write");
        if (rest.length) add(splitEqual(live(rest)), cls, 1);
      }
      break;
    }
    case "geo": {
      const up = children.filter(reachable);
      const targets = up.length ? up : children;
      if (node.config.mode === "failover") {
        // Everyone goes to the first healthy region; if that is not the home region, they pay the distance.
        const first = targets[0];
        const away = first !== children[0];
        for (const cls of FLOW_CLASSES)
          routes.push({ target: first.node.id, edgeId: first.edgeId, fraction: 1, from: cls, to: cls, detached: false, extraMs: away ? node.config.crossRegionMs : 0 });
      } else {
        // Users of a dead region are spread over the others and pay the distance.
        const awayShare = up.length ? (children.length - up.length) / children.length : 0;
        for (const cls of FLOW_CLASSES)
          for (const t of targets)
            routes.push({
              target: t.node.id,
              edgeId: t.edgeId,
              fraction: 1 / targets.length,
              from: cls,
              to: cls,
              detached: false,
              extraMs: awayShare * node.config.crossRegionMs,
            });
      }
      break;
    }
    case "lb": {
      const targets = live(children);
      for (const cls of FLOW_CLASSES)
        add(node.config.algorithm === "least_conn" ? splitByCapacity(targets, cls) : splitEqual(targets), cls, 1);
      break;
    }
    case "cdn": {
      const t = splitEqual(live(children));
      add(t, "read", 1 - node.config.hitRate);
      add(t, "write", 1);
      add(t, "async", 1);
      break;
    }
    case "app": {
      const g = classify(children);
      const upCaches = g.caches.filter(reachable);
      const others = g.others.length ? splitEqual(live(g.others)) : [];
      // Reads: cache-aside lookup, then misses to the DB tier.
      let missFraction = 1;
      if (upCaches.length) {
        add(splitEqual(upCaches), "read", 1);
        const hit = upCaches.reduce((a, c) => a + cacheHit(c.node), 0) / upCaches.length;
        // A cache wired to a database fetches its own misses (read-through).
        const readThrough = upCaches.every((c) => childrenOf(c.node.id).some((k) => isStore(k.node)));
        missFraction = readThrough ? 0 : 1 - hit;
      }
      add(storeReadTargets(g), "read", missFraction);
      // Writes (and anything async arriving at an app): queue if present, else the datastores.
      for (const cls of ["write", "async"] as const) {
        if (g.queues.length) add(splitEqual(live(g.queues)), cls, 1, "write");
        else {
          // Each datastore (the relational primary tier, each NoSQL store) takes an equal share.
          const stores = (g.primaries.length ? 1 : 0) + g.nosqls.length;
          if (g.primaries.length) add(splitEqual(live(g.primaries)), cls, 1 / stores, cls);
          for (const nq of g.nosqls) add([{ child: nq, w: 1 }], cls, 1 / stores, "write");
        }
        if (upCaches.length) add(splitEqual(upCaches), cls, 1, "write"); // invalidation
      }
      for (const b of [...g.blobs, ...g.searches]) {
        if (b.node.kind !== "object_storage" && b.node.kind !== "search") continue;
        const n = b.node.kind === "search" ? g.searches.length : g.blobs.length;
        const share = b.node.config.share / n;
        add([{ child: b, w: 1 }], "read", share, "read");
        add([{ child: b, w: 1 }], "write", share, "write");
      }
      if (node.config.calls === "split") for (const cls of ["read", "write", "async"] as const) add(others, cls, 1);
      else {
        // Every request calls every downstream service; a down one fails the request.
        const all = g.others.map((child) => ({ child, w: 1 }));
        const parallel = node.config.calls === "parallel";
        for (const cls of ["read", "write", "async"] as const) add(all, cls, 1, cls, false, parallel, true);
      }
      break;
    }
    case "worker": {
      const g = classify(children);
      const f = node.config.failureRate;
      const upCaches = g.caches.filter(reachable);
      for (const cls of ["async", "write", "read"] as const) {
        if (g.primaries.length) add(splitEqual(live(g.primaries)), cls, 1 - f, "async");
        for (const nq of g.nosqls) add([{ child: nq, w: 1 }], cls, 1 - f, "write");
        for (const sr of g.searches) add([{ child: sr, w: 1 }], cls, 1 - f, "write"); // indexing
        if (g.queues.length) add(splitEqual(live(g.queues)), cls, 1 - f, "write");
        if (g.dlqs.length) add(splitEqual(live(g.dlqs)), cls, f, "write");
        if (upCaches.length) add(splitEqual(upCaches), cls, 1 - f, "write");
        for (const b of g.blobs)
          if (b.node.kind === "object_storage")
            add([{ child: b, w: 1 }], cls, b.node.config.share / g.blobs.length, "write");
        if (g.others.length) add(splitEqual(live(g.others)), cls, 1 - f, "write");
      }
      if (!g.dlqs.length) lost.rps += sum(served) * f;
      break;
    }
    case "cache": {
      // Read-through: a cache wired to a database fetches its own misses.
      const g = classify(children);
      add(storeReadTargets(g), "read", 1 - cacheHit(node));
      break;
    }
    case "db_primary": {
      // Physical replication: every live replica replays every write.
      const g = classify(children);
      const up = g.replicas.filter(reachable);
      for (const r of up) {
        add([{ child: r, w: 1 }], "write", 1, "repl", true);
        add([{ child: r, w: 1 }], "async", 1, "repl", true);
      }
      break;
    }
    case "queue":
      // Consumption is pull-based and handled by the caller (absolute rates, detached).
      break;
    default:
      break;
  }
  return routes;
}

interface OwnLatency {
  p50: ClassVec;
  /** (p99 − p50)² per class; variances add along a path. */
  var: ClassVec;
}

/**
 * Instances an autoscaler wants for a pool running `current` instances at `demand`.
 * A dead band around the target keeps it from flapping by one instance.
 */
export function desiredInstances(current: number, demand: number, min: number, max: number, steady = false): number {
  const d = Number.isFinite(demand) ? Math.min(demand, 50) : 50;
  const raw = Math.ceil((current * d) / AUTOSCALE_TARGET - 1e-9);
  let want = current;
  if (steady) want = raw;
  else if (d > AUTOSCALE_TARGET * 1.15) want = Math.max(current + 1, raw);
  else if (d < AUTOSCALE_TARGET * 0.7) want = raw;
  return Math.min(max, Math.max(min, want));
}

type Autoscaled = Extract<SimNode, { kind: "app" | "worker" }>;
const isAutoscaled = (n: SimNode): n is Autoscaled => (n.kind === "app" || n.kind === "worker") && n.config.autoscale;

/** Graph with every autoscaled pool resized to the instances it currently runs. */
function scaledGraph(graph: SimGraph, scaled: Record<string, number>): SimGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((n) => {
      if (!isAutoscaled(n)) return n;
      const min = n.config.instances;
      const max = Math.max(min, n.config.maxInstances);
      const cur = Math.min(max, Math.max(min, Math.floor((scaled[n.id] ?? min) + 1e-9)));
      return { ...n, config: { ...n.config, instances: cur } } as SimNode;
    }),
  };
}

/**
 * Simulates the graph at its current state. Autoscaled pools that have no running
 * size yet start at the size their load needs; circuit breakers open on calls to
 * dependencies failing more than half the time (decided on the unprotected flows).
 */
export function simulate(input: SimGraph, state: SimState = emptyState()): SimResult {
  // Faults that amount to a configuration change are baked in first.
  const graph: SimGraph = { ...input, nodes: input.nodes.map(effectiveNode) };
  const frozen = graph.chaos?.scalingFrozen === true;
  const opts: RunOptions = { open: new Set(), multiplier: graph.chaos?.trafficMultiplier ?? 1, amp: new Map() };
  const pools = graph.nodes.filter(isAutoscaled);
  const scaled: Record<string, number> = { ...(state.scaled ?? {}) };
  const unset = pools.filter((n) => scaled[n.id] === undefined);
  const retrying = graph.nodes.filter((n) => n.kind === "client" && (n.faults?.retryStorm ?? 0) > 0 && !n.down);
  let result = simulateOnce(scaledGraph(graph, scaled), state, opts);
  // Steady sizing of new autoscaled pools and the retry-storm fixed point, together:
  // retries add load, which changes failures, which changes retries.
  for (let i = 0; i < (retrying.length ? 24 : 4) && (unset.length || retrying.length); i++) {
    let changed = false;
    if (i < 4)
      for (const n of unset) {
        const m = result.nodes[n.id];
        const cur = Math.floor(scaled[n.id] ?? n.config.instances);
        const want = desiredInstances(cur, m.demand, n.config.instances, Math.max(n.config.instances, n.config.maxInstances), true);
        if (want !== scaled[n.id]) changed = true;
        scaled[n.id] = want;
      }
    for (const c of retrying) {
      const r = c.faults!.retryStorm!;
      // Per-attempt failure seen by this client: attempts = 1 + f + f² + … + f^r.
      const f = Math.min(0.999, result.nodes[c.id].failRate);
      let want = 0;
      for (let k = 0; k <= r; k++) want += f ** k;
      const cur = opts.amp.get(c.id) ?? 1;
      const next = (cur + want) / 2; // damped
      if (Math.abs(next - cur) > 1e-3) changed = true;
      opts.amp.set(c.id, next);
    }
    if (!changed) break;
    result = simulateOnce(scaledGraph(graph, scaled), state, opts);
  }

  const open = opts.open;
  for (const n of graph.nodes) {
    if (n.kind !== "app" || !n.config.circuitBreaker || n.down) continue;
    for (const e of graph.edges)
      if (e.source === n.id && (result.nodes[e.target]?.failRate ?? 0) > BREAKER_THRESHOLD && result.edges[e.id] && !result.edges[e.id].async)
        open.add(e.id);
  }
  const sized = scaledGraph(graph, scaled);
  if (open.size) result = simulateOnce(sized, state, opts);

  for (const n of pools) {
    const m = result.nodes[n.id];
    const min = n.config.instances;
    const max = Math.max(min, n.config.maxInstances);
    const current = (sized.nodes.find((x) => x.id === n.id) as Autoscaled).config.instances;
    m.autoscale = {
      current,
      desired: n.down || frozen ? current : desiredInstances(current, m.demand, min, max),
      min,
      max,
      avgInstances: desiredInstances(current, m.demand * AVG_TO_PEAK, min, max, true),
    };
  }
  result.cost = estimateCost(graph, result);
  return result;
}

interface RunOptions {
  /** Edges whose circuit breaker is open. */
  open: Set<string>;
  /** Global traffic multiplier (load tests). */
  multiplier: number;
  /** Retry amplification per client (attempts per user request). */
  amp: Map<string, number>;
}

function simulateOnce(graph: SimGraph, state: SimState, opts: RunOptions): SimResult {
  const { open } = opts;
  const { byId, order, children, cycleEdges, edges } = normalizeGraph(graph);
  const edgeFaults = new Map(graph.edges.filter(hasEdgeFaults).map((e) => [e.id, e.faults!]));

  const arrivals = new Map<string, ClassVec>();
  for (const id of byId.keys()) arrivals.set(id, zero());
  const edgeFlow = new Map<string, ClassVec>();
  for (const e of edges) edgeFlow.set(e.id, zero());

  const routesOf = new Map<string, Route[]>();
  const ownOf = new Map<string, OwnLatency>();
  const dropFrac = new Map<string, ClassVec>();
  const metrics: Record<string, NodeMetrics> = {};
  let asyncLostRps = 0;

  for (const id of byId.keys()) {
    const n = byId.get(id)!;
    if (n.kind === "client") {
      const rps = clientRps(n, opts.multiplier) * (opts.amp.get(id) ?? 1);
      const a = arrivals.get(id)!;
      a.read += rps * n.config.readRatio;
      a.write += rps * (1 - n.config.readRatio);
    }
  }

  for (const id of order) {
    const node = byId.get(id)!;
    const spec = SPECS[node.kind];
    const arr = arrivals.get(id)!;
    const lambda = sum(arr);
    const kids = children.get(id)!;

    // ---- Admission: rate limiting -------------------------------------------------
    let throttled = 0;
    let admitted: ClassVec = { ...arr };
    if (!node.down && node.kind === "gateway" && node.config.rateLimit && lambda > node.config.limitRps) {
      const keep = node.config.limitRps / lambda;
      throttled = lambda * (1 - keep);
      admitted = { read: arr.read * keep, write: arr.write * keep, async: arr.async * keep, repl: arr.repl * keep };
    }
    const admittedTotal = sum(admitted);

    // ---- Capacity & M/M/c ----------------------------------------------------------
    const servers = nodeServers(node);
    const managed = !Number.isFinite(servers);
    const slow = Math.max(1, node.faults?.slowdown ?? 1);
    const svc = {} as ClassVec;
    for (const cls of FLOW_CLASSES) svc[cls] = nodeServiceMs(node, cls);
    const workMs = FLOW_CLASSES.reduce((acc, cls) => acc + admitted[cls] * svc[cls], 0); // ms of work per s
    const erlangs = workMs / 1000;
    const meanSvc = admittedTotal > 0 ? workMs / admittedTotal : svc.read || svc.write || svc.async || 1;
    let demand = managed || servers <= 0 ? (servers <= 0 && admittedTotal > 0 ? Infinity : 0) : erlangs / servers;

    // Third-party API: failed calls are retried, retries count against the quota,
    // and calls over the quota are rejected (which causes more retries).
    let external: NodeMetrics["external"];
    if (node.kind === "external" && !node.down && admittedTotal > 0) {
      const c = node.config;
      let attemptsPer = 1;
      let p = c.errorRate;
      for (let i = 0; i < 60; i++) {
        const q = c.quotaRps > 0 ? Math.min(1, c.quotaRps / (admittedTotal * attemptsPer)) : 1;
        p = 1 - (1 - c.errorRate) * q;
        let a = 0;
        for (let k = 0; k <= c.retries; k++) a += p ** k;
        attemptsPer = (attemptsPer + a) / 2; // damped fixed point
      }
      const attemptsRps = admittedTotal * attemptsPer;
      external = {
        attemptsRps,
        quotaUse: c.quotaRps > 0 ? attemptsRps / c.quotaRps : 0,
        callFailRate: p ** (c.retries + 1),
      };
      demand = external.quotaUse;
    }

    let realtime: NodeMetrics["realtime"];
    let connKeep = 1;
    if (node.kind === "realtime") {
      const lostShare = node.faults?.capacityLoss ?? 0;
      const limit = Math.max(0, node.config.instances) * (1 - lostShare) * connectionsPerInstance(node.config.tier);
      // Users who cannot hold a connection cannot send messages either.
      const connections = lambda * node.config.msgIntervalSec;
      connKeep = connections > limit ? limit / connections : 1;
      realtime = { connections, connectionLimit: limit, deliveriesPerSec: 0 };
      if (connKeep < 1) demand = Math.max(demand, connections / Math.max(1, limit));
    }

    let keep = 1;
    if (node.down) keep = 0;
    else if (external) keep = 1 - external.callFailRate;
    else if (!managed && demand > 1) keep = 1 / demand;
    // Over the connection limit: rejected users' messages fail, on top of any push overload.
    if (!node.down && connKeep < 1) keep = Math.min(keep, connKeep * Math.min(1, servers / Math.max(1e-9, erlangs)));
    // Read-only (disk full): writes are rejected, reads still served.
    const rejectWrites = !node.down && node.faults?.readOnly === true;
    const keepCls: ClassVec = { read: keep, write: rejectWrites ? 0 : keep, async: rejectWrites ? 0 : keep, repl: keep };
    const served: ClassVec = {
      read: admitted.read * keepCls.read,
      write: admitted.write * keepCls.write,
      async: admitted.async * keepCls.async,
      repl: admitted.repl * keepCls.repl,
    };
    const servedTotal = sum(served);
    const dropped = admittedTotal - servedTotal;
    asyncLostRps += admitted.async * (1 - keepCls.async);
    const admitShare = lambda > 0 ? admittedTotal / lambda : 1;
    const drop = zero();
    for (const cls of FLOW_CLASSES) drop[cls] = node.down ? 1 : 1 - admitShare * keepCls[cls];
    dropFrac.set(id, drop);

    // Own latency per class.
    const own: OwnLatency = { p50: zero(), var: zero() };
    let wait = { waitP50Ms: 0, waitP99Ms: 0 };
    let pen50 = 0;
    let pen99 = 0;
    if (!managed && servers > 0 && admittedTotal > 0) {
      const rhoCap = node.kind === "worker" ? PULL_RHO_MAX : RHO_MAX;
      const rho = Math.min(demand, rhoCap);
      wait = mmcWait(servers, rho * servers, meanSvc);
      if (demand > 1) {
        // Overload: bounded queues are full and requests sit until timeouts.
        const o = Math.min(1, demand - 1);
        pen50 = 150 + 850 * o;
        pen99 = 1500 + 1500 * o;
      }
    }
    for (const cls of FLOW_CLASSES) {
      const s = svc[cls];
      const base = spec.baseMs * slow;
      let p50 = base + expQuantile(s, 0.5) + wait.waitP50Ms + pen50;
      let p99 = base + expQuantile(s, 0.99) + wait.waitP99Ms + pen99 + (node.faults?.pauseMs ?? 0);
      if (node.kind === "external") {
        // Provider latency is roughly log-normal: p99 ≈ 3× the median. Retries repeat the wait.
        const attempts = external && admittedTotal > 0 ? external.attemptsRps / admittedTotal : 1;
        p50 = node.config.latencyMs * attempts;
        p99 = node.config.latencyMs * 3 * attempts;
      }
      own.p50[cls] = p50;
      own.var[cls] = (p99 - p50) ** 2;
    }
    ownOf.set(id, own);

    // ---- Routing -------------------------------------------------------------------
    const lost = { rps: 0 };
    let routes: Route[] = [];
    let queueInfo: NodeMetrics["queue"];
    if (!node.down) {
      if (node.kind === "queue") {
        const consumers = kids.filter(reachable);
        const capacities = consumers.map((c) => capacityRps(c.node, "async"));
        const consumerCap = capacities.reduce((a, b) => a + b, 0);
        const backlog = Math.max(0, state.backlog[id] ?? 0);
        const consume = consumers.length ? (backlog > 0 ? consumerCap : Math.min(servedTotal, consumerCap)) : 0;
        consumers.forEach((c, i) => {
          const w = Number.isFinite(consumerCap) ? capacities[i] / consumerCap : 1 / consumers.length;
          const rate = Number.isFinite(consume) ? consume * w : servedTotal * w;
          arrivals.get(c.node.id)!.async += rate;
          edgeFlow.get(c.edgeId)!.async += rate;
          routes.push({ target: c.node.id, edgeId: c.edgeId, fraction: 0, from: "write", to: "async", detached: true });
        });
        const consumed = Number.isFinite(consume) ? consume : servedTotal;
        queueInfo = {
          backlog,
          consumeRps: consumed,
          consumerCapacityRps: consumerCap,
          growthRps: servedTotal - consumed,
          lagSec: consumed > 0 ? backlog / consumed : backlog > 0 ? Infinity : 0,
        };
      } else {
        routes = routeNode(node, kids, lost, served, (cid) => children.get(cid) ?? []);
        for (const r of routes) {
          if (open.has(r.edgeId) && !r.detached) r.tripped = true;
          const ef = edgeFaults.get(r.edgeId);
          if (ef?.cut) r.cut = true;
          if (ef?.latencyMs) r.extraMs = (r.extraMs ?? 0) + ef.latencyMs;
        }
        for (const r of routes) {
          const rate = served[r.from] * r.fraction * (r.tripped ? BREAKER_PROBE : 1);
          if (rate <= 0 || r.cut) continue; // a partitioned call never arrives
          arrivals.get(r.target)![r.to] += rate;
          edgeFlow.get(r.edgeId)![r.to] += rate;
        }
      }
    }
    routesOf.set(id, routes);
    asyncLostRps += lost.rps;

    let capacity = managed ? Infinity : servers > 0 ? servers / (meanSvc / 1000) : 0;
    if (node.kind === "external" && node.config.quotaRps > 0) capacity = node.config.quotaRps;
    let status: NodeStatus;
    if (node.down) status = "down";
    else if (lambda <= 0 && !(queueInfo && queueInfo.backlog > 0)) status = "idle";
    else if (demand > 1) status = "overloaded";
    else if (demand > 0.85) status = "hot";
    else if (demand > 0.6) status = "warm";
    else status = "healthy";
    // A dead-letter queue is supposed to accumulate (messages are parked for humans).
    const parking = node.kind === "queue" && node.config.deadLetter;
    if (queueInfo && !parking && status !== "down" && queueInfo.growthRps > 0.5)
      status = queueInfo.lagSec > 60 ? "overloaded" : "hot";
    if (external && (status === "healthy" || status === "warm") && external.callFailRate > 0.01) status = "hot";
    const ownErrors = node.kind === "external" ? 0 : (node.faults?.errorRate ?? 0);
    if ((status === "healthy" || status === "warm") && (ownErrors > 0.01 || (rejectWrites && admitted.write + admitted.async > 0)))
      status = "hot";

    metrics[id] = {
      id,
      kind: node.kind,
      arrivals: arr,
      inRps: lambda,
      servedRps: servedTotal,
      droppedRps: dropped,
      throttledRps: throttled,
      capacityRps: capacity,
      demand: Number.isFinite(demand) ? demand : 1e9,
      utilization: managed ? 0 : Math.min(1, Number.isFinite(demand) ? demand : 1),
      servers: managed ? Infinity : servers,
      p50Ms: 0,
      p99Ms: 0,
      e2eP50Ms: 0,
      e2eP99Ms: 0,
      failRate: 0,
      status,
      queue: queueInfo,
      effectiveHitRate: node.kind === "cache" ? cacheHit(node) : undefined,
      lostRps: node.kind === "worker" ? lost.rps : undefined,
      external,
      hotShardShare: node.kind === "nosql" ? hotShardShare(node.config) : undefined,
      realtime: realtime && { ...realtime, deliveriesPerSec: node.kind === "realtime" ? servedTotal * node.config.fanout : 0 },
      openCircuits: routes.some((r) => r.tripped) ? [...new Set(routes.filter((r) => r.tripped).map((r) => r.target))] : undefined,
      faulted: hasNodeFaults(node) || undefined,
      retryAmplification: opts.amp.has(id) ? opts.amp.get(id) : undefined,
    };
  }

  // ---- Backward pass: end-to-end latency & failure -------------------------------
  const e50 = new Map<string, ClassVec>();
  const eVar = new Map<string, ClassVec>();
  const fail = new Map<string, ClassVec>();
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i];
    const own = ownOf.get(id)!;
    const drop = dropFrac.get(id)!;
    const routes = routesOf.get(id)!.filter((r) => !r.detached);
    const L = { ...own.p50 };
    const V = { ...own.var };
    const F = zero();
    const self = byId.get(id)!;
    const timeoutMs = self.kind === "app" ? self.config.timeoutMs : 0;
    const ownErr = self.kind === "external" || self.down ? 0 : (self.faults?.errorRate ?? 0);
    let worstTimeout = 0;
    for (const cls of FLOW_CLASSES) {
      let downstreamFail = 0;
      let fanoutOk = 1;
      let slowest50 = 0;
      let slowestVar = 0;
      for (const r of routes) {
        if (r.from !== cls) continue;
        let t50 = e50.get(r.target)![r.to] + (r.extraMs ?? 0);
        let tVar = eVar.get(r.target)![r.to];
        let f = fail.get(r.target)![r.to];
        const loss = edgeFaults.get(r.edgeId)?.lossRate ?? 0;
        if (loss > 0) {
          // Retransmits after a timeout; a call fails if the packet is lost three times running.
          t50 += loss * RETRANSMIT_MS;
          tVar += (RETRANSMIT_MS * Math.min(1, 4 * loss)) ** 2;
          f = f + (1 - f) * loss ** 3;
        }
        if (r.cut) {
          // Partition: the caller waits for its own timeout (or the network's) and fails.
          t50 = timeoutMs > 0 ? Math.min(timeoutMs, PARTITION_WAIT_MS) : PARTITION_WAIT_MS;
          tVar = 0;
          f = 1;
        } else if (r.tripped) {
          // Open breaker: most calls fail in about a millisecond, probes see the real dependency.
          t50 = BREAKER_PROBE * t50 + (1 - BREAKER_PROBE) * 1;
          tVar = BREAKER_PROBE * tVar;
          f = 1 - BREAKER_PROBE + BREAKER_PROBE * f;
        } else if (timeoutMs > 0 && t50 > 0) {
          const pT = timeoutShare(t50, Math.sqrt(tVar), timeoutMs);
          worstTimeout = Math.max(worstTimeout, pT);
          f = f + (1 - f) * pT;
          t50 = Math.min(t50, timeoutMs);
          tVar = Math.min(tVar, Math.max(0, timeoutMs - t50) ** 2);
        }
        const l = r.fraction * t50;
        const v = r.fraction * tVar;
        if (r.parallel) {
          slowest50 = Math.max(slowest50, l);
          slowestVar = Math.max(slowestVar, v);
        } else {
          L[cls] += l;
          V[cls] += v;
        }
        // Fan-out calls fail independently: the request survives only if every call does.
        if (r.fanout) fanoutOk *= 1 - Math.min(1, r.fraction * f);
        else downstreamFail += r.fraction * f;
      }
      L[cls] += slowest50;
      V[cls] += slowestVar;
      const downstream = 1 - (1 - Math.min(1, downstreamFail)) * fanoutOk;
      const d = drop[cls];
      F[cls] = d + (1 - d) * (1 - (1 - ownErr) * (1 - downstream));
    }
    e50.set(id, L);
    eVar.set(id, V);
    fail.set(id, F);

    const m = metrics[id];
    if (timeoutMs > 0) m.timeoutRate = worstTimeout;
    const w = m.inRps > 0 ? m.arrivals : ({ read: 1, write: 0, async: 0, repl: 0 } as ClassVec);
    const wt = sum(w);
    const avg = (v: ClassVec) => FLOW_CLASSES.reduce((a, c) => a + v[c] * w[c], 0) / wt;
    m.p50Ms = avg(own.p50);
    m.p99Ms = avg(own.p50) + Math.sqrt(avg(own.var));
    m.e2eP50Ms = avg(L);
    m.e2eP99Ms = avg(L) + Math.sqrt(avg(V));
    m.failRate = byId.get(id)!.down ? 1 : avg(F);
  }

  // ---- Edges ---------------------------------------------------------------------
  const edgeMetrics: Record<string, EdgeMetrics> = {};
  const detachedEdges = new Set<string>();
  for (const routes of routesOf.values()) for (const r of routes) if (r.detached) detachedEdges.add(r.edgeId);
  for (const e of edges) {
    const flow = edgeFlow.get(e.id)!;
    const rps = sum(flow);
    const target = byId.get(e.target)!;
    const tm = metrics[e.target];
    const L = e50.get(e.target)!;
    const F = fail.get(e.target)!;
    const latency = rps > 0 ? FLOW_CLASSES.reduce((a, c) => a + flow[c] * L[c], 0) / rps : tm.e2eP50Ms;
    const failRate = rps > 0 ? FLOW_CLASSES.reduce((a, c) => a + flow[c] * F[c], 0) / rps : tm.failRate;
    const source = metrics[e.source];
    let band: LatencyBand;
    const ef = edgeFaults.get(e.id);
    if ((target.down || ef?.cut) && (rps > 0 || source.inRps > 0)) band = "red";
    else if (rps < 0.01) band = "idle";
    else if (failRate > 0.01 || latency > LATENCY_AMBER_MS) band = "red";
    else if (latency > LATENCY_GREEN_MS || tm.status === "hot" || tm.status === "overloaded") band = "amber";
    else band = "green";
    const srcNode = byId.get(e.source)!;
    const parking = srcNode.kind === "queue" && srcNode.config.deadLetter;
    if (!parking && source.queue && source.queue.growthRps > 0.5) band = source.queue.lagSec > 60 ? "red" : "amber";
    const extra = (ef?.latencyMs ?? 0) + (ef?.lossRate ?? 0) * RETRANSMIT_MS;
    edgeMetrics[e.id] = {
      id: e.id,
      rps,
      latencyMs: ef?.cut ? PARTITION_WAIT_MS : latency + extra,
      band: extra > LATENCY_AMBER_MS && band !== "idle" ? "red" : band,
      async: detachedEdges.has(e.id),
      faulted: ef ? true : undefined,
    };
  }

  // ---- Summary -------------------------------------------------------------------
  let offered = 0;
  let success = 0;
  let lat50 = 0;
  let lat99 = 0;
  for (const n of byId.values()) {
    if (n.kind !== "client") continue;
    const m = metrics[n.id];
    if (m.inRps <= 0) continue;
    const amp = opts.amp.get(n.id) ?? 1;
    if (amp > 1 && n.faults?.retryStorm) {
      // A user request succeeds if any attempt does; it waits for every attempt it makes.
      const users = m.inRps / amp;
      const userFail = Math.min(1, m.failRate) ** (n.faults.retryStorm + 1);
      offered += users;
      success += users * (1 - userFail);
      lat50 += users * m.e2eP50Ms * amp;
      lat99 += users * m.e2eP99Ms * amp;
      continue;
    }
    offered += m.inRps;
    success += m.inRps * (1 - m.failRate);
    lat50 += m.inRps * m.e2eP50Ms;
    lat99 += m.inRps * m.e2eP99Ms;
  }
  const throttledRps = Object.values(metrics).reduce((a, m) => a + m.throttledRps, 0);
  const failedRps = Math.max(0, offered - success - throttledRps);
  let bottleneckId: string | null = null;
  let worst = 0.5;
  for (const m of Object.values(metrics)) {
    if (m.status === "down") continue;
    const bn = byId.get(m.id)!;
    if (bn.kind === "queue" && bn.config.deadLetter) continue;
    let id = m.id;
    let score = m.demand;
    if (m.queue && m.queue.growthRps > 0.5) {
      // A growing backlog means the consumers are the constraint: blame the busiest one.
      score = 1 + m.queue.growthRps / Math.max(1, m.inRps);
      const consumers = (children.get(m.id) ?? []).filter(reachable);
      const busiest = consumers.sort((a, b) => metrics[b.node.id].demand - metrics[a.node.id].demand)[0];
      if (busiest) id = busiest.node.id;
    }
    if (score > worst) {
      worst = score;
      bottleneckId = id;
    }
  }

  const result: SimResult = {
    nodes: metrics,
    edges: edgeMetrics,
    summary: {
      offeredRps: offered,
      successRps: success,
      failedRps,
      throttledRps,
      successRate: offered > 0 ? success / offered : 1,
      p50Ms: offered > 0 ? lat50 / offered : 0,
      p99Ms: offered > 0 ? lat99 / offered : 0,
      bottleneckId,
      asyncLostRps,
    },
    cost: { total: 0, byCategory: { compute: 0, database: 0, cache: 0, messaging: 0, network: 0, storage: 0 }, lines: [] },
    cycleEdges,
  };
  return result;
}

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 via erf). */
function normCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** Share of calls slower than `timeoutMs`, fitting a log-normal to the call's p50 and p99 − p50 spread. */
export function timeoutShare(p50: number, spread: number, timeoutMs: number): number {
  if (timeoutMs <= 0 || p50 <= 0) return 0;
  const p99 = p50 + spread;
  const sigma = Math.max(0.05, Math.log(p99 / p50) / 2.326);
  return 1 - normCdf((Math.log(timeoutMs) - Math.log(p50)) / sigma);
}

/**
 * Advances queue backlogs by `dtSec` of simulated time using the rates in `result`.
 * Backlog beyond the retention window is discarded (Kafka deletes old segments).
 */
export function stepState(graph: SimGraph, state: SimState, result: SimResult, dtSec: number): SimState {
  const backlog: Record<string, number> = {};
  for (const n of graph.nodes) {
    if (n.kind !== "queue") continue;
    const m = result.nodes[n.id];
    if (!m?.queue) continue;
    const next = Math.max(0, m.queue.backlog + m.queue.growthRps * dtSec);
    const retentionCap = Math.max(m.servedRps, 1) * n.config.retentionHours * 3600;
    if (next > 0.5) backlog[n.id] = Math.min(next, retentionCap);
  }
  // Autoscalers: new instances take about a minute to boot (+50% of the pool per minute);
  // scale-in is slower (−10% per minute) so a brief lull does not drop capacity.
  const scaled: Record<string, number> = {};
  for (const n of graph.nodes) {
    const a = result.nodes[n.id]?.autoscale;
    if (!a) continue;
    const cur = Math.min(a.max, Math.max(a.min, state.scaled?.[n.id] ?? a.current));
    scaled[n.id] =
      a.desired > cur
        ? Math.min(a.desired, cur + (dtSec * Math.max(1, cur * 0.5)) / 60)
        : Math.max(a.desired, cur - (dtSec * Math.max(1, cur * 0.1)) / 60);
  }
  return { backlog, scaled };
}
