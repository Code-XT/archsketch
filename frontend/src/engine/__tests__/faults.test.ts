import { describe, expect, it } from "vitest";
import { chaosActive, sanitizeEdgeFaults, sanitizeNodeFaults, withoutChaos } from "../faults";
import { edge, makeNode, presetById } from "../presets";
import { simulate } from "../simulate";
import type { EdgeFaults, NodeFaults, SimGraph } from "../types";

const preset = (id: string) => presetById(id)!.graph();
const fault = (g: SimGraph, id: string, faults: NodeFaults): SimGraph => ({
  ...g,
  nodes: g.nodes.map((n) => (n.id === id ? { ...n, faults: { ...n.faults, ...faults } } : n)),
});
const edgeFault = (g: SimGraph, source: string, target: string, faults: EdgeFaults): SimGraph => ({
  ...g,
  edges: g.edges.map((e) => (e.source === source && e.target === target ? { ...e, faults } : e)),
});

/** client → lb → app-a, app-b → db: enough capacity that one app can carry everything. */
function twoApps(): SimGraph {
  const client = makeNode("client", "c", { config: { rps: 1000, readRatio: 0.9 } });
  const lb = makeNode("lb", "lb");
  const a = makeNode("app", "app-a", { config: { instances: 4, tier: "large" } });
  const b = makeNode("app", "app-b", { config: { instances: 4, tier: "large" } });
  const db = makeNode("db_primary", "db", { config: { tier: "large" } });
  return { nodes: [client, lb, a, b, db], edges: [edge("c", "lb"), edge("lb", "app-a"), edge("lb", "app-b"), edge("app-a", "db"), edge("app-b", "db")] };
}

describe("infrastructure faults", () => {
  it("losing half the instances halves capacity and doubles utilisation", () => {
    const g = preset("url-shortener");
    const before = simulate(g).nodes.app;
    const after = simulate(fault(g, "app", { capacityLoss: 0.5 })).nodes.app;
    expect(after.servers).toBe(before.servers / 2);
    expect(after.demand).toBeCloseTo(before.demand * 2, 5);
    expect(after.faulted).toBe(true);
  });

  it("a slow disk makes the database N× busier and slower", () => {
    const g = preset("monolith");
    const before = simulate(withoutChaos(g)).nodes.db;
    const after = simulate(fault(g, "db", { slowdown: 3 }));
    expect(after.nodes.db.demand).toBeCloseTo(before.demand * 3, 5);
    expect(after.summary.successRate).toBeLessThan(0.5); // 98% busy × 3 is far past capacity
  });
});

describe("application faults", () => {
  it("a bad deploy fails its share of requests", () => {
    const r = simulate(fault(preset("payments"), "api", { errorRate: 0.2 }));
    expect(r.summary.successRate).toBeCloseTo(0.8, 2);
    expect(r.nodes.api.status).toBe("hot");
  });

  it("GC pauses hit the tail, not the median", () => {
    const g = preset("payments");
    const before = simulate(g).summary;
    const after = simulate(fault(g, "api", { pauseMs: 400 })).summary;
    expect(after.p50Ms).toBeCloseTo(before.p50Ms, 5);
    expect(after.p99Ms - before.p99Ms).toBeGreaterThan(150);
  });

  it("client retries amplify load into an overloaded system", () => {
    const g = preset("monolith");
    g.chaos = { trafficMultiplier: 1.3 };
    const plain = simulate(g);
    const storm = simulate(fault(g, "clients", { retryStorm: 3 }));
    const amp = storm.nodes.clients.retryAmplification!;
    expect(amp).toBeGreaterThan(1.2);
    expect(storm.nodes.clients.inRps).toBeGreaterThan(plain.nodes.clients.inRps * 1.2);
    expect(storm.nodes.db.inRps).toBeGreaterThan(plain.nodes.db.inRps);
    // Offered load is still counted in user requests.
    expect(storm.summary.offeredRps).toBeCloseTo(plain.summary.offeredRps, 0);
  });

  it("retries rescue a little loss when there is spare capacity", () => {
    const g = fault(preset("payments"), "api", { errorRate: 0.1 });
    const plain = simulate(g).summary.successRate;
    const retried = simulate(fault(g, "clients", { retryStorm: 2 })).summary.successRate;
    expect(plain).toBeCloseTo(0.9, 2);
    expect(retried).toBeGreaterThan(0.99);
  });
});

describe("data faults", () => {
  it("a flushed cache sends every read to the databases", () => {
    const g = preset("url-shortener");
    const before = simulate(g);
    const after = simulate(fault(g, "redis", { hitRateLoss: 1 }));
    const dbReads = (r: typeof before) => r.nodes.replica1.inRps + r.nodes.replica2.inRps + r.nodes.primary.arrivals.read;
    expect(dbReads(after)).toBeGreaterThan(dbReads(before) * 3);
    // The replicas have the headroom to absorb it here, but every read now pays for the database.
    expect(after.summary.p50Ms).toBeGreaterThan(before.summary.p50Ms + 1);
  });

  it("lagging replicas push reads onto the primary", () => {
    let g = preset("url-shortener");
    g = fault(fault(g, "replica1", { replicaLag: true }), "replica2", { replicaLag: true });
    const r = simulate(g);
    expect(r.nodes.replica1.arrivals.read).toBe(0);
    expect(r.nodes.primary.arrivals.read).toBeGreaterThan(0);
    expect(r.nodes.replica1.arrivals.repl).toBeGreaterThan(0); // still replicating
  });

  it("a read-only database fails the writes and serves the reads", () => {
    const r = simulate(fault(preset("monolith"), "db", { readOnly: true }));
    expect(r.summary.successRate).toBeCloseTo(0.8, 2); // the monolith is 80% reads
    expect(r.nodes.db.servedRps).toBeCloseTo(r.nodes.db.arrivals.read, 5);
  });

  it("a hot key shrinks the store to its busiest shard", () => {
    const g = preset("checkout");
    const before = simulate(g).nodes["inventory-db"];
    const after = simulate(fault(g, "inventory-db", { hotKey: 0.9 })).nodes["inventory-db"];
    expect(after.servers).toBeLessThan(before.servers);
    expect(after.hotShardShare).toBeGreaterThan(0.9);
  });

  it("poison messages go to the dead-letter queue", () => {
    const g = preset("payments");
    const before = simulate(g).nodes.dlq.inRps;
    const after = simulate(fault(g, "workers", { poisonRate: 0.2 })).nodes.dlq.inRps;
    expect(after).toBeGreaterThan(before + 100);
  });
});

describe("dependency faults", () => {
  it("a brownout multiplies calls through retries and fails some checkouts", () => {
    const g = preset("checkout");
    const before = simulate(g);
    const after = simulate(fault(g, "fraud", { errorRate: 0.5 }));
    expect(after.nodes.fraud.external!.attemptsRps).toBeGreaterThan(before.nodes.fraud.external!.attemptsRps * 1.3);
    expect(after.summary.successRate).toBeLessThan(before.summary.successRate);
  });

  it("slow responses add to the latency of every call", () => {
    const g = preset("checkout");
    const before = simulate(g).summary.p50Ms;
    const after = simulate(fault(g, "payments", { slowdown: 4 })).summary.p50Ms;
    expect(after - before).toBeGreaterThan(500);
  });

  it("a tightened rate limit rejects calls over the new quota", () => {
    const g = preset("checkout");
    const r = simulate(fault(g, "payments", { quotaCut: 0.5 }));
    expect(r.nodes.payments.external!.quotaUse).toBeGreaterThan(1);
    expect(r.summary.successRate).toBeLessThan(simulate(g).summary.successRate);
  });
});

describe("network faults", () => {
  it("a load balancer routes around a partitioned backend", () => {
    const g = edgeFault(twoApps(), "lb", "app-a", { cut: true });
    const r = simulate(g);
    expect(r.nodes["app-a"].inRps).toBe(0);
    expect(r.nodes["app-b"].inRps).toBeCloseTo(1000, 5);
    expect(r.summary.successRate).toBeCloseTo(1, 5);
    expect(r.edges["e-lb-app-a"].band).toBe("red");
    expect(r.edges["e-lb-app-a"].faulted).toBe(true);
  });

  it("with no other way, a partition fails every request after a timeout", () => {
    const r = simulate(edgeFault(preset("monolith"), "app", "db", { cut: true }));
    expect(r.nodes.db.inRps).toBe(0);
    expect(r.summary.successRate).toBeLessThan(0.01);
    expect(r.summary.p50Ms).toBeGreaterThan(2000);
  });

  it("added latency and packet loss show up end to end", () => {
    const g = preset("monolith");
    const base = simulate(g).summary;
    const slow = simulate(edgeFault(g, "app", "db", { latencyMs: 200 })).summary;
    expect(slow.p50Ms - base.p50Ms).toBeCloseTo(200, 0);
    const lossy = simulate(edgeFault(g, "app", "db", { lossRate: 0.1 })).summary;
    expect(lossy.p50Ms - base.p50Ms).toBeCloseTo(20, 0);
    expect(lossy.successRate).toBeCloseTo(base.successRate * (1 - 0.001), 3);
  });
});

describe("global chaos", () => {
  it("the traffic multiplier scales every client", () => {
    const g = preset("chat");
    const base = simulate(g).summary.offeredRps;
    g.chaos = { trafficMultiplier: 2 };
    expect(simulate(g).summary.offeredRps).toBeCloseTo(base * 2, 5);
  });

  it("frozen autoscaling keeps pools where they are", () => {
    const g = preset("chat");
    g.chaos = { trafficMultiplier: 3, scalingFrozen: true };
    const r = simulate(g, { backlog: {}, scaled: { chat: 4, indexers: 20 } });
    expect(r.nodes.chat.autoscale!.desired).toBe(r.nodes.chat.autoscale!.current);
  });

  it("knows when chaos is active and can clear all of it", () => {
    let g = fault(preset("monolith"), "db", { slowdown: 2 });
    g = edgeFault(g, "app", "db", { latencyMs: 50 });
    g.chaos = { scalingFrozen: true };
    expect(chaosActive(g)).toBe(true);
    const clean = withoutChaos(g);
    expect(chaosActive(clean)).toBe(false);
    expect(simulate(clean).summary).toEqual(simulate(preset("monolith")).summary);
  });
});

describe("sanitizing faults", () => {
  it("keeps only faults that apply to the kind, clamped", () => {
    expect(sanitizeNodeFaults("app", { errorRate: 3, slowdown: 0.5, hotKey: 0.5, junk: 1 })).toEqual({ errorRate: 1 });
    expect(sanitizeNodeFaults("db_replica", { replicaLag: true, readOnly: true })).toEqual({ replicaLag: true });
    expect(sanitizeNodeFaults("client", {})).toBeUndefined();
    expect(sanitizeEdgeFaults({ cut: "yes", latencyMs: 99999, lossRate: -1 })).toEqual({ latencyMs: 5000 });
  });
});
