/**
 * Deterministic, offline architecture audit.
 *
 * Single points of failure are found with a chaos probe rather than pure graph
 * theory: every stateful/compute component is killed in turn and the graph is
 * re-simulated. If the success rate falls and the component has no internal
 * redundancy (instances, standby, replicas, broker quorum) it is a SPOF. This
 * catches structural cut-vertices *and* load-bearing components such as a cache
 * whose failure would stampede the database.
 */
import { capacityRps, simulate } from "./simulate";
import { connectionsPerInstance, hotShardShare, nextTier, SPECS, TIER_MULT } from "./catalog";
import { freshId, type GraphFix, type PatchOp } from "./patch";
import type { NodeKind, NodeMetrics, SimGraph, SimNode, SimResult, Tier } from "./types";

export type Severity = "critical" | "warning" | "info";

export interface Finding {
  id: string;
  rule: string;
  severity: Severity;
  title: string;
  detail: string;
  nodeIds: string[];
  fix?: GraphFix;
}

export interface AuditReport {
  score: number;
  grade: "A" | "B" | "C" | "D" | "F";
  findings: Finding[];
}

const PENALTY: Record<Severity, number> = { critical: 18, warning: 7, info: 2 };
const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };
const TARGET_UTIL = 0.65;
export const MAX_SPOF_PROBES = 40;
const pct = (f: number) => `${Math.round(f * 100)}%`;
const rps = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : `${Math.round(n)}`);

/** True when a whole-component outage is already mitigated inside the component. */
export function internallyRedundant(n: SimNode): boolean {
  switch (n.kind) {
    case "app":
    case "worker":
      return n.config.instances >= 2;
    case "db_primary":
      return n.config.standby;
    case "cache":
      return n.config.replicas >= 1;
    case "queue":
      return n.config.brokers >= 3;
    case "nosql":
      return n.config.replication >= 2;
    case "realtime":
      return n.config.instances >= 2;
    case "search":
      return n.config.nodes >= 2 && n.config.replicas >= 1;
    default:
      return SPECS[n.kind].managed;
  }
}

function redundancyFix(n: SimNode): GraphFix | undefined {
  switch (n.kind) {
    case "app":
    case "worker":
      return { label: `Run ${n.label} on 2+ instances`, ops: [{ op: "update", id: n.id, config: { instances: Math.max(2, n.config.instances) } }] };
    case "db_primary":
      return { label: "Enable a Multi-AZ standby", ops: [{ op: "update", id: n.id, config: { standby: true } }] };
    case "cache":
      return { label: "Add a Redis replica", ops: [{ op: "update", id: n.id, config: { replicas: 1 } }] };
    case "queue":
      return { label: "Use a 3-broker quorum", ops: [{ op: "update", id: n.id, config: { brokers: 3 } }] };
    case "nosql":
      return { label: "Keep 3 copies of every shard", ops: [{ op: "update", id: n.id, config: { replication: 3 } }] };
    case "realtime":
      return { label: `Run ${n.label} on 2+ instances`, ops: [{ op: "update", id: n.id, config: { instances: 2 } }] };
    case "search":
      return {
        label: "Run 3 nodes with a replica of every shard",
        ops: [{ op: "update", id: n.id, config: { nodes: Math.max(3, n.config.nodes), replicas: 1 } }],
      };
    default:
      return undefined;
  }
}

/** Fix that brings a saturated component back under TARGET_UTIL, if one exists. */
function scaleFix(g: SimGraph, n: SimNode, demand: number, m?: NodeMetrics): GraphFix | undefined {
  const need = demand / TARGET_UTIL;
  switch (n.kind) {
    case "app":
    case "worker": {
      if (n.config.autoscale && m?.autoscale) {
        const maxInstances = Math.min(200, Math.max(n.config.maxInstances + 1, Math.ceil(m.autoscale.current * need)));
        return {
          label: `Let ${n.label} scale to ${maxInstances} instances`,
          ops: [{ op: "update", id: n.id, config: { maxInstances } }],
        };
      }
      let instances = Math.ceil(n.config.instances * need);
      let tier: Tier = n.config.tier;
      while (instances > 40 && nextTier(tier)) {
        const t = nextTier(tier)!;
        instances = Math.ceil((instances * TIER_MULT[tier]) / TIER_MULT[t]);
        tier = t;
      }
      instances = Math.min(200, Math.max(instances, n.config.instances + 1));
      return {
        label: `Scale ${n.label} to ${instances} × ${tier}`,
        ops: [{ op: "update", id: n.id, config: { instances, tier } }],
      };
    }
    case "db_primary":
    case "db_replica": {
      let tier: Tier = n.config.tier;
      let d = demand;
      while (d > TARGET_UTIL && nextTier(tier)) {
        const t = nextTier(tier)!;
        d = (d * TIER_MULT[tier]) / TIER_MULT[t];
        tier = t;
      }
      if (tier !== n.config.tier && d <= 1)
        return { label: `Resize ${n.label} to ${tier}`, ops: [{ op: "update", id: n.id, config: { tier } }] };
      if (n.kind === "db_replica") return addReplicaFix(g, n);
      return undefined;
    }
    case "cache": {
      const t = nextTier(n.config.tier);
      if (t) return { label: `Resize ${n.label} to ${t}`, ops: [{ op: "update", id: n.id, config: { tier: t } }] };
      return { label: "Add Redis read replicas", ops: [{ op: "update", id: n.id, config: { replicas: Math.min(5, n.config.replicas + 2) } }] };
    }
    case "nosql": {
      // More shards only help while keys are spread evenly; a hot key stays on one shard.
      const target = hotShardShare(n.config) / need;
      for (let shards = n.config.shards + 1; shards <= 256; shards++)
        if (hotShardShare({ ...n.config, shards }) <= target)
          return { label: `Grow ${n.label} to ${shards} shards`, ops: [{ op: "update", id: n.id, config: { shards } }] };
      const t = nextTier(n.config.tier);
      if (t && demand / 2 <= 1) return { label: `Resize ${n.label} nodes to ${t}`, ops: [{ op: "update", id: n.id, config: { tier: t } }] };
      return undefined;
    }
    case "realtime": {
      const forConns = Math.ceil((m?.realtime?.connections ?? 0) / (connectionsPerInstance(n.config.tier) * 0.8));
      const instances = Math.min(200, Math.max(n.config.instances + 1, Math.ceil(n.config.instances * need), forConns));
      return { label: `Scale ${n.label} to ${instances} instances`, ops: [{ op: "update", id: n.id, config: { instances } }] };
    }
    case "search": {
      const nodes = Math.min(100, Math.max(n.config.nodes + 1, Math.ceil(n.config.nodes * need)));
      return { label: `Grow ${n.label} to ${nodes} nodes`, ops: [{ op: "update", id: n.id, config: { nodes } }] };
    }
    case "queue":
      return {
        label: `Add brokers to ${n.label}`,
        ops: [{ op: "update", id: n.id, config: { brokers: Math.min(30, Math.ceil(n.config.brokers * need)) } }],
      };
    default:
      return undefined;
  }
}

function addReplicaFix(g: SimGraph, replica: SimNode): GraphFix {
  const id = freshId(g, `${replica.id}-b`);
  const parents = g.edges.filter((e) => e.target === replica.id).map((e) => e.source);
  return {
    label: "Add another read replica",
    ops: [
      { op: "add", node: { id, kind: "db_replica", label: `${replica.label} (2)`, config: { ...replica.config } } },
      ...parents.map((p): PatchOp => ({ op: "connect", source: p, target: id })),
    ],
  };
}

const parentsOf = (g: SimGraph, id: string) => g.edges.filter((e) => e.target === id).map((e) => e.source);
const childrenOf = (g: SimGraph, id: string) => g.edges.filter((e) => e.source === id).map((e) => e.target);

export function auditGraph(graph: SimGraph, result: SimResult = simulate(graph)): AuditReport {
  const findings: Finding[] = [];
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const kindOf = (id: string): NodeKind | undefined => byId.get(id)?.kind;
  const add = (f: Finding) => findings.push(f);
  const baseline = result.summary.successRate;

  // ---- 1. Single points of failure (chaos probe) ---------------------------------
  if (result.summary.offeredRps > 0) {
    // Each probe is a full re-simulation; bound the work to the busiest components.
    const candidates = graph.nodes
      .filter((n) => !n.down && !SPECS[n.kind].managed && n.kind !== "client" && (result.nodes[n.id]?.inRps ?? 0) > 0)
      .sort((a, b) => result.nodes[b.id].inRps - result.nodes[a.id].inRps)
      .slice(0, MAX_SPOF_PROBES);
    for (const n of candidates) {
      const probe = simulate({ ...graph, nodes: graph.nodes.map((m) => (m.id === n.id ? ({ ...m, down: true } as SimNode) : m)) });
      const impact = baseline - probe.summary.successRate;
      if (impact <= 0.01) continue;
      if (internallyRedundant(n)) continue;
      const herd = n.kind === "cache";
      add({
        id: `spof:${n.id}`,
        rule: "spof",
        severity: impact >= 0.25 || n.kind === "db_primary" ? "critical" : "warning",
        title: herd ? `${n.label} is load-bearing and has no replica` : `${n.label} is a single point of failure`,
        detail: herd
          ? `If this cache dies, every read falls through to the database and ${pct(impact)} of requests start failing (thundering herd). Add a replica so a node loss fails over instead of stampeding the DB.`
          : `Taking it down fails ${pct(impact)} of requests and nothing takes over. ${
              n.kind === "db_primary"
                ? "Writes have nowhere else to go; a standby gives automatic failover."
                : "Give it redundancy so one machine failing is a non-event."
            }`,
        nodeIds: [n.id],
        fix: redundancyFix(n),
      });
    }
  }

  // ---- 2. Saturation ---------------------------------------------------------------
  for (const n of graph.nodes) {
    const m = result.nodes[n.id];
    if (!m || n.down || SPECS[n.kind].managed || m.inRps <= 0) continue;
    if (n.kind === "worker") continue; // pull consumers are judged by their queue's backlog (rule 5)
    const a = m.autoscale;
    if (a && a.desired > a.current && m.demand > 0.85) {
      // Still booting instances: the autoscaler is already on it.
      add({
        id: `scaling:${n.id}`,
        rule: "scaling-out",
        severity: "warning",
        title: `${n.label} is scaling out from ${a.current} to ${a.desired} instances`,
        detail: `New instances take about a minute to start, so a sudden spike is overloaded until they arrive (${pct(m.demand)} of capacity now). Keep more warm instances as the minimum if spikes are sudden.`,
        nodeIds: [n.id],
      });
      continue;
    }
    if (m.demand > 1) {
      add({
        id: `overload:${n.id}`,
        rule: "overload",
        severity: "critical",
        title: `${n.label} is overloaded and dropping ${rps(m.droppedRps)} rps`,
        detail: `Offered load is ${pct(m.demand)} of its capacity (${rps(m.capacityRps)} rps at the current mix). Requests above capacity time out, which is what turns the edges red.`,
        nodeIds: [n.id],
        fix: scaleFix(graph, n, m.demand, m),
      });
    } else if (m.demand > 0.85) {
      add({
        id: `hot:${n.id}`,
        rule: "hot",
        severity: "warning",
        title: `${n.label} is running at ${pct(m.demand)} utilisation`,
        detail: `Queueing delay grows sharply above ~80% (its own p99 is already ${Math.round(m.p99Ms)} ms). Any spike will tip it over.`,
        nodeIds: [n.id],
        fix: scaleFix(graph, n, m.demand, m),
      });
    }
  }

  // ---- 3. Read-heavy database without a cache -------------------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "db_primary" && n.kind !== "db_replica") continue;
    const m = result.nodes[n.id];
    if (!m || m.arrivals.read < 500) continue;
    const readWork = m.arrivals.read * (SPECS[n.kind].serviceMs.read ?? 1);
    const totalWork = Object.entries(m.arrivals).reduce(
      (a, [cls, v]) => a + v * (SPECS[n.kind].serviceMs[cls as keyof typeof m.arrivals] ?? 0),
      0,
    );
    if (readWork / Math.max(1e-9, totalWork) < 0.5) continue;
    const apps = parentsOf(graph, n.id).filter((p) => kindOf(p) === "app");
    if (!apps.length || apps.some((a) => childrenOf(graph, a).some((c) => kindOf(c) === "cache"))) continue;
    const cacheId = freshId(graph, "redis");
    add({
      id: `nocache:${n.id}`,
      rule: "missing-cache",
      severity: m.demand > 0.85 ? "critical" : "warning",
      title: `${n.label} serves ${rps(m.arrivals.read)} reads/s with no cache in front`,
      detail: `Reads make up most of this database's work. A Redis cache-aside layer with an 85% hit rate would remove most of that load and cut read latency to under a millisecond.`,
      nodeIds: [n.id, ...apps],
      fix: {
        label: "Add a Redis cache",
        ops: [
          { op: "add", node: { id: cacheId, kind: "cache", label: "Redis", config: { hitRate: 0.85, ttlSec: 300, tier: "medium", replicas: 1 } } },
          ...apps.map((a): PatchOp => ({ op: "connect", source: a, target: cacheId })),
        ],
      },
    });
  }

  // ---- 4. Synchronous write bottleneck --------------------------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "db_primary") continue;
    const m = result.nodes[n.id];
    if (!m || m.arrivals.write <= 0) continue;
    const writeShare = (m.arrivals.write * 15) / Math.max(1e-9, m.demand * m.servers * 1000);
    if (!(m.arrivals.write > 3000 || (m.demand > 0.7 && writeShare > 0.3))) continue;
    const writers = parentsOf(graph, n.id).filter((p) => kindOf(p) === "app");
    if (!writers.length) continue;
    const perInstance = capacityRps({ id: "x", kind: "worker", label: "", config: { ...SPECS.worker.defaults, instances: 1, tier: "large", failureRate: 0 } }, "async");
    const instances = Math.min(200, Math.max(2, Math.ceil((m.arrivals.write * 1.3) / perInstance)));
    const qId = freshId(graph, "write-queue");
    const wId = freshId(graph, "writers");
    const dlqId = freshId(graph, "write-dlq");
    add({
      id: `syncwrite:${n.id}`,
      rule: "sync-writes",
      severity: m.demand > 1 ? "critical" : "warning",
      title: `${rps(m.arrivals.write)} writes/s hit ${n.label} synchronously`,
      detail:
        "Every request waits on the primary's write path, so a write burst stalls the whole API. Accept writes into a durable queue and persist them with idempotent workers; the API acks in milliseconds and the queue soaks up spikes (reads become eventually consistent).",
      nodeIds: [n.id, ...writers],
      fix: {
        label: "Buffer writes through Kafka + workers",
        ops: [
          { op: "add", node: { id: qId, kind: "queue", label: "Write queue", config: { brokers: 3, deadLetter: false, retentionHours: 72 } } },
          { op: "add", node: { id: wId, kind: "worker", label: "Write workers", config: { instances, tier: "large", failureRate: 0.005 } } },
          { op: "add", node: { id: dlqId, kind: "queue", label: "Dead-letter queue", config: { brokers: 3, deadLetter: true, retentionHours: 336 } } },
          ...writers.map((a): PatchOp => ({ op: "connect", source: a, target: qId })),
          { op: "connect", source: qId, target: wId },
          { op: "connect", source: wId, target: n.id },
          { op: "connect", source: wId, target: dlqId },
        ],
      },
    });
  }

  // ---- 5. Queues falling behind ---------------------------------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "queue" || n.config.deadLetter || n.down) continue;
    const q = result.nodes[n.id]?.queue;
    if (!q || q.growthRps <= 0.5) continue;
    const consumers = childrenOf(graph, n.id).map((c) => byId.get(c)!).filter((c) => !c.down);
    const workers = consumers.filter((c): c is Extract<SimNode, { kind: "worker" }> => c.kind === "worker");
    const inflow = result.nodes[n.id].servedRps;
    let fix: GraphFix | undefined;
    if (workers.length) {
      const ratio = inflow / Math.max(1, q.consumerCapacityRps);
      fix = {
        label: "Scale consumers to match inflow",
        ops: workers.map((w): PatchOp => ({
          op: "update",
          id: w.id,
          config: { instances: Math.min(200, Math.ceil(w.config.instances * ratio * 1.25)) },
        })),
      };
    } else if (!consumers.length) {
      const wId = freshId(graph, "consumers");
      fix = {
        label: "Add a consumer pool",
        ops: [
          { op: "add", node: { id: wId, kind: "worker", label: "Consumers", config: { instances: Math.max(2, Math.ceil((inflow * 1.3) / 640)), tier: "large" } } },
          { op: "connect", source: n.id, target: wId },
        ],
      };
    }
    add({
      id: `backlog:${n.id}`,
      rule: "queue-backlog",
      severity: consumers.length ? "warning" : "critical",
      title: consumers.length ? `${n.label} is falling behind by ${rps(q.growthRps)} msg/s` : `${n.label} has no consumers`,
      detail: consumers.length
        ? `Consumers handle ${rps(q.consumerCapacityRps)} msg/s but ${rps(inflow)} msg/s arrive. A queue buys time during a spike; under sustained load lag grows until retention deletes unprocessed messages.`
        : "Messages are accepted but nothing ever processes them.",
      nodeIds: [n.id, ...workers.map((w) => w.id)],
      fix,
    });
  }

  // ---- 6. Workers without a dead-letter queue -------------------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "worker" || n.config.failureRate <= 0) continue;
    const hasDlq = childrenOf(graph, n.id).some((c) => {
      const k = byId.get(c);
      return k?.kind === "queue" && k.config.deadLetter;
    });
    if (hasDlq) continue;
    const id = freshId(graph, "dlq");
    add({
      id: `nodlq:${n.id}`,
      rule: "missing-dlq",
      severity: "warning",
      title: `${n.label} drops poison messages`,
      detail: `${pct(n.config.failureRate)} of messages fail permanently and are lost without a dead-letter queue, with no way to inspect or replay them.`,
      nodeIds: [n.id],
      fix: {
        label: "Add a dead-letter queue",
        ops: [
          { op: "add", node: { id, kind: "queue", label: "Dead-letter queue", config: { brokers: 3, deadLetter: true, retentionHours: 336 } } },
          { op: "connect", source: n.id, target: id },
        ],
      },
    });
  }

  // ---- 7. Missing rate limiting ---------------------------------------------------
  for (const c of graph.nodes) {
    if (c.kind !== "client" || c.config.rps < 1000) continue;
    const reachable = new Set<string>();
    const stack = [c.id];
    while (stack.length) {
      const id = stack.pop()!;
      for (const k of childrenOf(graph, id)) {
        if (reachable.has(k)) continue;
        reachable.add(k);
        stack.push(k);
      }
    }
    // WebSocket gateways bound what they admit by their connection capacity.
    if ([...reachable].some((id) => byId.get(id)!.kind === "realtime")) continue;
    const gateways = [...reachable].map((id) => byId.get(id)!).filter((n) => n.kind === "gateway");
    if (gateways.some((gw) => gw.kind === "gateway" && gw.config.rateLimit)) continue;
    const limit = Math.ceil((c.config.rps * 1.5) / 1000) * 1000;
    const direct = childrenOf(graph, c.id);
    let fix: GraphFix;
    if (gateways.length) {
      fix = { label: "Enable rate limiting", ops: gateways.map((gw): PatchOp => ({ op: "update", id: gw.id, config: { rateLimit: true, limitRps: limit } })) };
    } else {
      const gwId = freshId(graph, "gateway");
      fix = {
        label: "Put a rate-limited API gateway in front",
        ops: [
          { op: "add", node: { id: gwId, kind: "gateway", label: "API Gateway", config: { rateLimit: true, limitRps: limit } } },
          ...direct.flatMap((d): PatchOp[] => [
            { op: "disconnect", source: c.id, target: d },
            { op: "connect", source: gwId, target: d },
          ]),
          { op: "connect", source: c.id, target: gwId },
        ],
      };
    }
    add({
      id: `ratelimit:${c.id}`,
      rule: "missing-rate-limit",
      severity: "warning",
      title: `No rate limiter protects the backend from ${c.label}`,
      detail: `A retry storm, abusive client or flash sale (try one from Chaos) goes straight to the services. A limit of ~${rps(limit)} rps sheds the excess with cheap 429s instead of letting it melt the database.`,
      nodeIds: [c.id],
      fix,
    });
  }

  // ---- 8. Reads on the primary with no replicas -----------------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "db_primary") continue;
    const m = result.nodes[n.id];
    if (!m || m.arrivals.read < 1000 || m.demand < 0.6) continue;
    const readers = parentsOf(graph, n.id).filter((p) => kindOf(p) === "app");
    if (!readers.length || readers.some((a) => childrenOf(graph, a).some((c) => kindOf(c) === "db_replica"))) continue;
    const id = freshId(graph, "replica");
    add({
      id: `noreplica:${n.id}`,
      rule: "reads-on-primary",
      severity: "info",
      title: `${n.label} serves reads and writes alone`,
      detail: "Read replicas take read traffic off the single writer and give you a warm copy for failover. Replicas replay every write, so size them like the primary.",
      nodeIds: [n.id],
      fix: {
        label: "Add a read replica",
        ops: [
          { op: "add", node: { id, kind: "db_replica", label: "Read replica", config: { tier: n.config.tier } } },
          ...readers.map((a): PatchOp => ({ op: "connect", source: a, target: id })),
          { op: "connect", source: n.id, target: id },
        ],
      },
    });
  }

  // ---- 9. Round-robin over uneven backends ----------------------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "lb" || n.config.algorithm !== "round_robin") continue;
    const caps = childrenOf(graph, n.id)
      .map((id) => capacityRps(byId.get(id)!))
      .filter((c) => Number.isFinite(c) && c > 0);
    if (caps.length < 2 || Math.max(...caps) / Math.min(...caps) < 1.5) continue;
    add({
      id: `rr:${n.id}`,
      rule: "lb-round-robin",
      severity: "info",
      title: `${n.label} splits traffic evenly across unequal backends`,
      detail: "Round-robin sends the small pool as much traffic as the big one. Least-connections weights by capacity.",
      nodeIds: [n.id],
      fix: { label: "Switch to least connections", ops: [{ op: "update", id: n.id, config: { algorithm: "least_conn" } }] },
    });
  }

  // ---- 10. Read-heavy global traffic without a CDN --------------------------------
  for (const c of graph.nodes) {
    if (c.kind !== "client" || c.config.rps < 20000 || c.config.readRatio < 0.8) continue;
    const direct = childrenOf(graph, c.id);
    if (!direct.length || direct.some((d) => kindOf(d) === "cdn")) continue;
    const id = freshId(graph, "cdn");
    add({
      id: `nocdn:${c.id}`,
      rule: "missing-cdn",
      severity: "info",
      title: `${c.label} sends ${rps(c.config.rps)} rps of mostly reads to origin`,
      detail: "Cacheable responses served from the edge never touch your servers and arrive faster for distant users.",
      nodeIds: [c.id],
      fix: {
        label: "Put a CDN in front",
        ops: [
          { op: "add", node: { id, kind: "cdn", label: "CDN", config: { hitRate: 0.5 } } },
          ...direct.flatMap((d): PatchOp[] => [
            { op: "disconnect", source: c.id, target: d },
            { op: "connect", source: id, target: d },
          ]),
          { op: "connect", source: c.id, target: id },
        ],
      },
    });
  }

  // ---- 12. Hot partition in a sharded store ----------------------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "nosql" || n.down) continue;
    const m = result.nodes[n.id];
    const share = hotShardShare(n.config);
    const even = 1 / n.config.shards;
    if (!m || m.demand <= 0.6 || n.config.shards < 2 || share < even * 2) continue;
    add({
      id: `hotshard:${n.id}`,
      rule: "hot-partition",
      severity: m.demand > 1 ? "critical" : "warning",
      title: `One shard of ${n.label} takes ${pct(share)} of its traffic`,
      detail: `With ${n.config.shards} shards each should see about ${pct(even)}. A few very popular keys keep landing on the same shard, so adding shards barely helps. Spread hot keys with a random suffix (write sharding) or cache them in front.`,
      nodeIds: [n.id],
      fix: { label: "Spread hot keys across shards", ops: [{ op: "update", id: n.id, config: { hotKeySkew: 0.02 } }] },
    });
  }

  // ---- 13. Third-party APIs: quota, retry storms, slow synchronous calls ----------
  for (const n of graph.nodes) {
    if (n.kind !== "external" || n.down) continue;
    const m = result.nodes[n.id];
    const ext = m?.external;
    if (!m || !ext || m.inRps <= 0) continue;
    const amplification = ext.attemptsRps / m.inRps;
    const lessRetry: GraphFix | undefined =
      n.config.retries > 1 ? { label: "Retry at most once", ops: [{ op: "update", id: n.id, config: { retries: 1 } }] } : undefined;
    if (ext.quotaUse > 0.8) {
      add({
        id: `quota:${n.id}`,
        rule: "api-quota",
        severity: ext.quotaUse > 1 ? "critical" : "warning",
        title:
          ext.quotaUse > 1
            ? `${n.label} rejects calls: ${rps(ext.attemptsRps)} calls/s against a ${rps(n.config.quotaRps)}/s quota`
            : `${n.label} is at ${pct(ext.quotaUse)} of its quota`,
        detail: `You can't scale someone else's API. ${
          amplification > 1.1 ? `Retries already multiply your calls by ${amplification.toFixed(2)}×, and each rejection triggers more. ` : ""
        }Ask the provider for a higher quota, cache responses, or move the call behind a queue so bursts are smoothed out.`,
        nodeIds: [n.id],
        fix: lessRetry,
      });
    } else if (n.config.retries >= 2 && amplification >= 1.15) {
      add({
        id: `retries:${n.id}`,
        rule: "retry-storm",
        severity: "warning",
        title: `Retries to ${n.label} multiply calls by ${amplification.toFixed(2)}×`,
        detail: "When the provider struggles, every retry adds load right when it can least take it. Retry once with backoff, and stop retrying when it keeps failing (circuit breaker).",
        nodeIds: [n.id],
        fix: lessRetry,
      });
    }
    const syncCallers = parentsOf(graph, n.id).filter((p) => kindOf(p) === "app");
    if (syncCallers.length && n.config.latencyMs >= 300) {
      add({
        id: `slowapi:${n.id}`,
        rule: "slow-dependency",
        severity: "info",
        title: `Requests wait about ${Math.round(m.p50Ms)} ms for ${n.label}`,
        detail: "A slow provider on the request path sets your latency. If the user does not need the answer right away, call it from a worker behind a queue.",
        nodeIds: [n.id, ...syncCallers],
      });
    }
  }

  // ---- 14. WebSockets without a pub/sub backplane ---------------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "realtime" || n.config.instances < 2) continue;
    const kids = childrenOf(graph, n.id).map((id) => byId.get(id)!);
    if (kids.some((k) => k.kind === "cache" || k.kind === "queue")) continue;
    const id = freshId(graph, "pubsub");
    add({
      id: `pubsub:${n.id}`,
      rule: "no-backplane",
      severity: "warning",
      title: `${n.label} has ${n.config.instances} instances but no pub/sub between them`,
      detail:
        "A message arrives on one instance, but its recipients are connected to all of them. Without a shared channel (Redis pub/sub, Kafka), users on the other instances never get it.",
      nodeIds: [n.id],
      fix: {
        label: "Add a Redis pub/sub backplane",
        ops: [
          { op: "add", node: { id, kind: "cache", label: "Redis pub/sub", config: { hitRate: 0, ttlSec: 60, tier: "medium", replicas: 1 } } },
          { op: "connect", source: n.id, target: id },
        ],
      },
    });
  }

  // ---- 15. Regions that cannot absorb a neighbour's users -------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "geo" || n.down || (result.nodes[n.id]?.inRps ?? 0) <= 0) continue;
    const all = childrenOf(graph, n.id);
    const regions = all.filter((id) => !byId.get(id)!.down);
    if (all.length < 2) {
      add({
        id: `oneregion:${n.id}`,
        rule: "single-region",
        severity: "info",
        title: `${n.label} has only one region to send users to`,
        detail: "Connect a second region (its own load balancer and services) so a regional outage has somewhere to go.",
        nodeIds: [n.id],
      });
      continue;
    }
    // With a region already down, the remaining one has nowhere to fail over to.
    const tested = regions.length < 2 ? [] : n.config.mode === "failover" ? regions.slice(0, 1) : regions;
    for (const r of tested) {
      const probe = simulate({ ...graph, nodes: graph.nodes.map((x) => (x.id === r ? ({ ...x, down: true } as SimNode) : x)) });
      const loss = baseline - probe.summary.successRate;
      if (loss <= 0.01) continue;
      add({
        id: `regionloss:${r}`,
        rule: "region-capacity",
        severity: loss >= 0.25 ? "critical" : "warning",
        title: `If ${byId.get(r)!.label} goes down, the other regions can't absorb its users`,
        detail: `${pct(loss)} of requests would fail after failover. Every region needs headroom for the traffic it inherits (or autoscaling that reaches it).`,
        nodeIds: [r],
      });
    }
  }

  // ---- 16. Calls to third-party APIs without a timeout ----------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "app" || n.config.timeoutMs > 0 || (result.nodes[n.id]?.inRps ?? 0) <= 0) continue;
    const apis = childrenOf(graph, n.id).map((id) => byId.get(id)!).filter((k) => k.kind === "external");
    if (!apis.length) continue;
    const slowest = Math.max(...apis.map((k) => (k.kind === "external" ? k.config.latencyMs : 0)));
    const timeoutMs = Math.max(500, Math.ceil((slowest * 5) / 100) * 100);
    add({
      id: `notimeout:${n.id}`,
      rule: "no-timeout",
      severity: "info",
      title: `${n.label} waits on ${apis.map((k) => k.label).join(", ")} with no timeout`,
      detail: "When a provider slows down, requests hang for as long as it does. Give up after a few times its normal latency, and stop calling it while it is failing.",
      nodeIds: [n.id, ...apis.map((k) => k.id)],
      fix: {
        label: `Add a ${timeoutMs >= 1000 ? `${timeoutMs / 1000} s` : `${timeoutMs} ms`} timeout and a circuit breaker`,
        ops: [{ op: "update", id: n.id, config: { timeoutMs, circuitBreaker: true } }],
      },
    });
  }

  // ---- 17. Over-sharded search ----------------------------------------------------
  for (const n of graph.nodes) {
    if (n.kind !== "search" || n.config.shards <= n.config.nodes * 3) continue;
    const m = result.nodes[n.id];
    if (!m || m.arrivals.read <= 0) continue;
    add({
      id: `oversharded:${n.id}`,
      rule: "over-sharded",
      severity: "info",
      title: `${n.label} has ${n.config.shards} shards on ${n.config.nodes} nodes`,
      detail: "Every search touches every shard, so extra shards make each query more expensive. Keep shards close to the number of nodes unless the index is very large.",
      nodeIds: [n.id],
      fix: { label: `Use ${n.config.nodes} shards`, ops: [{ op: "update", id: n.id, config: { shards: n.config.nodes } }] },
    });
  }

  // ---- 11. Hygiene: cycles, offline components, orphans ---------------------------
  for (const eid of result.cycleEdges) {
    const e = graph.edges.find((x) => x.id === eid)!;
    add({
      id: `cycle:${eid}`,
      rule: "cycle",
      severity: "warning",
      title: `Connection ${byId.get(e.source)?.label} → ${byId.get(e.target)?.label} creates a loop`,
      detail: "Request loops amplify traffic without bound. The simulator ignores this edge.",
      nodeIds: [e.source, e.target],
      fix: { label: "Remove the looping connection", ops: [{ op: "disconnect", source: e.source, target: e.target }] },
    });
  }
  for (const n of graph.nodes) {
    if (n.down) {
      add({
        id: `down:${n.id}`,
        rule: "offline",
        severity: "info",
        title: `${n.label} is offline (chaos test)`,
        detail: "Findings reflect the degraded state. Restore it to audit the healthy architecture.",
        nodeIds: [n.id],
        fix: { label: "Restore component", ops: [{ op: "update", id: n.id, down: false }] },
      });
    } else if (n.kind !== "client" && parentsOf(graph, n.id).length === 0) {
      add({
        id: `orphan:${n.id}`,
        rule: "orphan",
        severity: "info",
        title: `${n.label} receives no traffic`,
        detail: "Nothing connects to it. Wire it into a request path or remove it; it still costs money.",
        nodeIds: [n.id],
      });
    }
  }

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const score = Math.max(0, 100 - findings.reduce((a, f) => a + PENALTY[f.severity], 0));
  const grade = score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F";
  return { score, grade, findings };
}
