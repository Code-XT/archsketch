import { describe, expect, it } from "vitest";
import { auditGraph } from "../audit";
import { desiredInstances, simulate, stepState, timeoutShare } from "../simulate";
import { edge, makeNode, presetById } from "../presets";
import type { SimGraph, SimState } from "../types";

const down = (g: SimGraph, id: string) => {
  g.nodes.find((n) => n.id === id)!.down = true;
  return g;
};

describe("global traffic manager", () => {
  const regions = (mode: "active_active" | "failover"): SimGraph => ({
    nodes: [
      makeNode("client", "c", { config: { rps: 4000, readRatio: 1 } }),
      makeNode("geo", "geo", { config: { mode, crossRegionMs: 80 } }),
      makeNode("app", "eu", { config: { instances: 4, tier: "medium" } }),
      makeNode("app", "us", { config: { instances: 4, tier: "medium" } }),
    ],
    edges: [edge("c", "geo"), edge("geo", "eu"), edge("geo", "us")],
  });

  it("active-active spreads users; failover sends all to the first region", () => {
    const aa = simulate(regions("active_active"));
    expect(aa.nodes.eu.inRps).toBeCloseTo(2000);
    const fo = simulate(regions("failover"));
    expect(fo.nodes.eu.inRps).toBeCloseTo(4000);
    expect(fo.nodes.us.inRps).toBe(0);
  });

  it("moves users off a dead region and charges them the distance", () => {
    const healthy = simulate(regions("failover")).nodes.c.e2eP50Ms;
    const r = simulate(down(regions("failover"), "eu"));
    expect(r.nodes.us.inRps).toBeCloseTo(4000);
    expect(r.summary.successRate).toBeCloseTo(1);
    expect(r.nodes.c.e2eP50Ms - healthy).toBeCloseTo(80, 0);
  });

  it("flags a region that cannot take over its neighbour's users", () => {
    const g = regions("active_active");
    // One 4k rps instance per region at 3k each: 75% busy, 150% after failover.
    for (const n of g.nodes) if (n.kind === "client") n.config.rps = 6000;
    for (const n of g.nodes) if (n.kind === "app") n.config.instances = 1;
    const rules = auditGraph(g).findings.filter((f) => f.rule === "region-capacity");
    expect(rules.map((f) => f.nodeIds[0]).sort()).toEqual(["eu", "us"]);
  });
});

describe("WebSocket gateway", () => {
  const ws = (rps: number, instances: number, extra: SimGraph["nodes"] = []): SimGraph => ({
    nodes: [
      makeNode("client", "c", { config: { rps, readRatio: 0 } }),
      makeNode("realtime", "ws", { config: { instances, tier: "medium", msgIntervalSec: 60, fanout: 10 } }),
      ...extra,
    ],
    edges: [edge("c", "ws"), ...extra.map((n) => edge("ws", n.id))],
  });

  it("derives connections from traffic and pushes each message to its recipients", () => {
    const m = simulate(ws(500, 2)).nodes.ws;
    expect(m.realtime!.connections).toBe(30000);
    expect(m.realtime!.connectionLimit).toBe(100000);
    expect(m.realtime!.deliveriesPerSec).toBeCloseTo(5000);
  });

  it("rejects users beyond the connection limit", () => {
    // 3,000 msg/s × 60 s = 180k users on room for 100k.
    const r = simulate(ws(3000, 2));
    expect(r.nodes.ws.status).toBe("overloaded");
    expect(r.summary.successRate).toBeCloseTo(100000 / 180000, 2);
  });

  it("sends every message to the pub/sub backplane and warns when there is none", () => {
    const withBus = ws(500, 2, [makeNode("cache", "bus"), makeNode("app", "svc")]);
    const r = simulate(withBus);
    expect(r.nodes.bus.inRps).toBeCloseTo(500);
    expect(r.nodes.svc.inRps).toBeCloseTo(500);
    expect(auditGraph(ws(500, 2)).findings.some((f) => f.rule === "no-backplane")).toBe(true);
    expect(auditGraph(withBus).findings.some((f) => f.rule === "no-backplane")).toBe(false);
  });
});

describe("search cluster", () => {
  const g = (shards: number, replicas: number): SimGraph => ({
    nodes: [
      makeNode("client", "c", { config: { rps: 2000, readRatio: 0.9 } }),
      makeNode("app", "api", { config: { instances: 4, tier: "large" } }),
      makeNode("search", "es", { config: { nodes: 3, tier: "medium", shards, replicas, share: 0.5 } }),
    ],
    edges: [edge("c", "api"), edge("api", "es")],
  });

  it("receives its share of searches and indexing", () => {
    const m = simulate(g(3, 1)).nodes.es;
    expect(m.arrivals.read).toBeCloseTo(900);
    expect(m.arrivals.write).toBeCloseTo(100);
  });

  it("gets more expensive per query with more shards", () => {
    expect(simulate(g(30, 1)).nodes.es.demand).toBeGreaterThan(simulate(g(3, 1)).nodes.es.demand * 4);
    expect(auditGraph(g(30, 1)).findings.find((f) => f.rule === "over-sharded")?.fix?.ops).toEqual([
      { op: "update", id: "es", config: { shards: 3 } },
    ]);
  });
});

describe("autoscaling", () => {
  const pool = (rps: number): SimGraph => ({
    nodes: [
      makeNode("client", "c", { config: { rps, readRatio: 1 } }),
      makeNode("app", "api", { config: { instances: 2, tier: "medium", autoscale: true, maxInstances: 20 } }),
    ],
    edges: [edge("c", "api")],
  });

  it("starts at the size its load needs, between the bounds", () => {
    // 4k reads/s per medium instance; 10k rps at 60% target needs ceil(10k / 2.4k) = 5.
    expect(simulate(pool(10000)).nodes.api.autoscale).toMatchObject({ current: 5, desired: 5, min: 2, max: 20 });
    expect(simulate(pool(100)).nodes.api.autoscale!.current).toBe(2);
    expect(simulate(pool(500000)).nodes.api.autoscale!.current).toBe(20);
  });

  it("takes simulated minutes to catch up with a spike", () => {
    const g = pool(10000);
    let state: SimState = { backlog: {}, scaled: { api: 5 } };
    for (const n of g.nodes) if (n.kind === "client") n.spike = true; // 50k rps needs 21 → capped at 20
    let r = simulate(g, state);
    expect(r.nodes.api.status).toBe("overloaded");
    expect(r.nodes.api.autoscale!.desired).toBeGreaterThan(5);
    let t = 0;
    while (r.nodes.api.autoscale!.desired !== r.nodes.api.autoscale!.current && t < 600) {
      state = stepState(g, state, r, 5);
      r = simulate(g, state);
      t += 5;
    }
    // +50% of the pool per minute: 5 → 19 instances takes a few simulated minutes.
    expect(t).toBeGreaterThan(120);
    expect(t).toBeLessThan(300);
    expect(r.nodes.api.autoscale!.current).toBeGreaterThanOrEqual(19);
    expect(r.nodes.api.status).not.toBe("overloaded");
  });

  it("does not flap around the target", () => {
    expect(desiredInstances(10, 0.6, 1, 50)).toBe(10);
    expect(desiredInstances(10, 0.66, 1, 50)).toBe(10);
    expect(desiredInstances(10, 0.9, 1, 50)).toBe(15);
    expect(desiredInstances(10, 0.3, 1, 50)).toBe(5);
  });

  it("bills autoscaled pools at their average size", () => {
    const fixed = pool(10000);
    for (const n of fixed.nodes) if (n.kind === "app") Object.assign(n.config, { autoscale: false, instances: 5 });
    expect(simulate(pool(10000)).cost.byCategory.compute).toBeLessThan(simulate(fixed).cost.byCategory.compute);
  });
});

describe("timeouts and circuit breakers", () => {
  const calls = (guard: { timeoutMs?: number; circuitBreaker?: boolean }, api: object): SimGraph => ({
    nodes: [
      makeNode("client", "c", { config: { rps: 1000, readRatio: 1 } }),
      makeNode("app", "svc", { config: { instances: 4, tier: "large", ...guard } }),
      makeNode("external", "x", { config: { latencyMs: 200, errorRate: 0, quotaRps: 0, retries: 0, ...api } }),
    ],
    edges: [edge("c", "svc"), edge("svc", "x")],
  });

  it("estimates the share of slow calls from p50 and p99", () => {
    expect(timeoutShare(100, 200, 10000)).toBeLessThan(1e-6);
    expect(timeoutShare(100, 200, 300)).toBeCloseTo(0.01, 2);
    expect(timeoutShare(100, 200, 100)).toBeCloseTo(0.5, 2);
  });

  it("a timeout caps latency and turns slow calls into failures", () => {
    const none = simulate(calls({}, {}));
    const capped = simulate(calls({ timeoutMs: 300 }, {}));
    expect(capped.nodes.svc.e2eP99Ms).toBeLessThan(none.nodes.svc.e2eP99Ms);
    expect(capped.nodes.svc.timeoutRate).toBeGreaterThan(0.005);
    expect(capped.summary.successRate).toBeLessThan(none.summary.successRate);
  });

  it("an open breaker fails fast and takes load off a struggling dependency", () => {
    const api = { quotaRps: 300, retries: 3 };
    const open = simulate(calls({ circuitBreaker: true }, api));
    const closed = simulate(calls({}, api));
    expect(open.nodes.svc.openCircuits).toEqual(["x"]);
    expect(open.nodes.x.external!.attemptsRps).toBeLessThan(closed.nodes.x.external!.attemptsRps / 5);
    expect(open.nodes.c.e2eP50Ms).toBeLessThan(closed.nodes.c.e2eP50Ms / 5);
  });

  it("suggests both for calls to third-party APIs", () => {
    const f = auditGraph(calls({}, {})).findings.find((x) => x.rule === "no-timeout");
    expect(f?.fix?.ops).toEqual([{ op: "update", id: "svc", config: { timeoutMs: 1000, circuitBreaker: true } }]);
  });
});

describe("global chat preset", () => {
  it("survives losing a region and grades well", () => {
    const g = presetById("chat")!.graph();
    expect(simulate(g).summary.successRate).toBeGreaterThan(0.999);
    expect(["A", "B"]).toContain(auditGraph(g).grade);
    expect(simulate(down(presetById("chat")!.graph(), "ws-eu")).summary.successRate).toBeGreaterThan(0.999);
  });
});
