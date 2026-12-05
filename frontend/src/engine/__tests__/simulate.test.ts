import { describe, expect, it } from "vitest";
import { capacityRps, effectiveHitRate, simulate, stepState, SPIKE_MULTIPLIER } from "../simulate";
import { edge, makeNode, presetById } from "../presets";
import type { SimGraph, SimNode, SimState } from "../types";

const preset = (id: string) => presetById(id)!.graph();
const node = (g: SimGraph, id: string) => g.nodes.find((n) => n.id === id)!;
function setRps(g: SimGraph, rps: number) {
  for (const n of g.nodes) if (n.kind === "client") n.config.rps = rps;
  return g;
}
function kill(g: SimGraph, ...ids: string[]) {
  for (const id of ids) node(g, id).down = true;
  return g;
}

describe("determinism & robustness", () => {
  it("returns identical results for identical inputs", () => {
    const a = simulate(preset("url-shortener"));
    const b = simulate(preset("url-shortener"));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("handles an empty graph", () => {
    const r = simulate({ nodes: [], edges: [] });
    expect(r.summary.offeredRps).toBe(0);
    expect(r.summary.successRate).toBe(1);
    expect(r.cost.total).toBe(0);
  });

  it("ignores cycle-closing edges instead of looping forever", () => {
    const g: SimGraph = {
      nodes: [makeNode("client", "c", { config: { rps: 100 } }), makeNode("app", "a"), makeNode("app", "b")],
      edges: [edge("c", "a"), edge("a", "b"), edge("b", "a")],
    };
    const r = simulate(g);
    expect(r.cycleEdges).toEqual(["e-b-a"]);
    expect(r.nodes.b.inRps).toBeCloseTo(100);
  });

  it("drops dangling edges and self-loops", () => {
    const g: SimGraph = {
      nodes: [makeNode("client", "c", { config: { rps: 10 } }), makeNode("app", "a")],
      edges: [edge("c", "a"), edge("a", "a"), edge("a", "ghost")],
    };
    const r = simulate(g);
    expect(Object.keys(r.edges)).toEqual(["e-c-a"]);
  });
});

describe("naive monolith", () => {
  it("is healthy at 2k RPS", () => {
    const r = simulate(setRps(preset("monolith"), 2000));
    expect(r.summary.successRate).toBe(1);
    expect(r.nodes.db.status).toBe("healthy");
    expect(r.summary.p99Ms).toBeLessThan(100);
    expect(r.edges["e-app-db"].band).toBe("green");
  });

  it("runs the database hot at 5k RPS", () => {
    const r = simulate(setRps(preset("monolith"), 5000));
    expect(r.nodes.db.demand).toBeGreaterThan(0.9);
    expect(r.nodes.db.demand).toBeLessThan(1);
    expect(r.summary.bottleneckId).toBe("db");
  });

  it("breaks past ~5.5k RPS: the database drops requests and edges turn red", () => {
    const r = simulate(setRps(preset("monolith"), 6000));
    expect(r.nodes.db.status).toBe("overloaded");
    expect(r.nodes.db.droppedRps).toBeGreaterThan(0);
    expect(r.nodes.app.droppedRps).toBe(0);
    expect(r.summary.successRate).toBeLessThan(1);
    expect(r.summary.bottleneckId).toBe("db");
    expect(r.edges["e-app-db"].band).toBe("red");
    expect(r.summary.p50Ms).toBeGreaterThan(250);
  });

  it("conserves flow: success + failed = offered", () => {
    const r = simulate(setRps(preset("monolith"), 8000));
    const s = r.summary;
    expect(s.successRps + s.failedRps + s.throttledRps).toBeCloseTo(s.offeredRps, 6);
    // Each dropped request is dropped exactly once.
    const drops = Object.values(r.nodes).reduce((a, m) => a + m.droppedRps, 0);
    expect(r.nodes.app.droppedRps).toBeGreaterThan(0); // at 8k the app saturates too
    expect(s.failedRps).toBeCloseTo(drops, 6);
  });
});

describe("read path: CDN offload, cache bypass, replicas", () => {
  it("CDN serves hitRate of reads at the edge; misses + writes reach origin", () => {
    const r = simulate(preset("url-shortener"));
    // 100k RPS, 95% reads, 60% CDN hit → 38k misses + 5k writes
    expect(r.nodes.lb.inRps).toBeCloseTo(95000 * 0.4 + 5000, 6);
  });

  it("Redis hits bypass the database tier", () => {
    const g = preset("url-shortener");
    const r = simulate(g);
    const cache = node(g, "redis");
    if (cache.kind !== "cache") throw new Error();
    const hit = effectiveHitRate(cache.config.hitRate, cache.config.ttlSec);
    const replicaReads = r.nodes.replica1.arrivals.read + r.nodes.replica2.arrivals.read;
    expect(replicaReads).toBeCloseTo(38000 * (1 - hit), 6);
    expect(r.nodes.redis.effectiveHitRate).toBeCloseTo(hit, 10);
  });

  it("routes reads to replicas, writes to the primary, and replicates writes", () => {
    const r = simulate(preset("url-shortener"));
    expect(r.nodes.primary.arrivals.read).toBe(0);
    expect(r.nodes.primary.arrivals.write).toBeCloseTo(5000, 6);
    expect(r.nodes.replica1.arrivals.repl).toBeCloseTo(5000, 6);
    expect(r.nodes.replica1.arrivals.write).toBe(0);
    expect(r.edges["e-primary-replica1"].async).toBe(true);
  });

  it("is green end-to-end at 100k RPS", () => {
    const r = simulate(preset("url-shortener"));
    expect(r.summary.successRate).toBe(1);
    for (const e of Object.values(r.edges)) expect(e.band).toBe("green");
  });

  it("shorter cache TTL lowers the effective hit rate", () => {
    expect(effectiveHitRate(0.9, 3)).toBeLessThan(effectiveHitRate(0.9, 300));
    expect(effectiveHitRate(0.9, 300)).toBeLessThan(0.9);
  });
});

describe("chaos: outages", () => {
  it("killing Redis sends every read to the replicas (thundering herd)", () => {
    const before = simulate(preset("url-shortener"));
    const after = simulate(kill(preset("url-shortener"), "redis"));
    const reads = (r: typeof before) => r.nodes.replica1.arrivals.read + r.nodes.replica2.arrivals.read;
    expect(reads(after)).toBeCloseTo(38000, 6);
    expect(reads(after)).toBeGreaterThan(reads(before) * 5);
    expect(after.nodes.redis.status).toBe("down");
    expect(after.edges["e-app-redis"].band).toBe("red");
  });

  it("killing one replica shifts its reads to the survivor", () => {
    const r = simulate(kill(preset("url-shortener"), "replica1"));
    expect(r.nodes.replica1.inRps).toBe(0);
    expect(r.nodes.replica2.arrivals.read).toBeGreaterThan(0);
    expect(r.summary.successRate).toBe(1);
  });

  it("killing every replica falls back to the primary for reads", () => {
    const r = simulate(kill(preset("url-shortener"), "replica1", "replica2"));
    expect(r.nodes.primary.arrivals.read).toBeGreaterThan(0);
  });

  it("killing the only primary fails all writes but reads keep working", () => {
    const r = simulate(kill(preset("url-shortener"), "primary"));
    expect(r.summary.successRate).toBeCloseTo(0.95, 6);
  });

  it("a load balancer routes around a dead backend", () => {
    const g: SimGraph = {
      nodes: [
        makeNode("client", "c", { config: { rps: 4000, readRatio: 1 } }),
        makeNode("lb", "lb"),
        makeNode("app", "a1", { config: { instances: 2, tier: "large" } }),
        makeNode("app", "a2", { config: { instances: 2, tier: "large" } }),
      ],
      edges: [edge("c", "lb"), edge("lb", "a1"), edge("lb", "a2")],
    };
    kill(g, "a1");
    const r = simulate(g);
    expect(r.nodes.a2.inRps).toBeCloseTo(4000);
    expect(r.summary.successRate).toBe(1);
  });

  it("a single path through a dead node fails everything", () => {
    const r = simulate(kill(preset("monolith"), "app"));
    expect(r.summary.successRate).toBe(0);
    expect(r.edges["e-clients-app"].band).toBe("red");
  });
});

describe("chaos: 5x flash-sale spike", () => {
  it("multiplies offered load", () => {
    const g = preset("monolith");
    node(g, "clients").spike = true;
    expect(simulate(g).summary.offeredRps).toBe(5000 * SPIKE_MULTIPLIER);
  });

  it("the payments queue absorbs the spike: API stays fast, backlog grows, then drains", () => {
    const g = preset("payments");
    node(g, "clients").spike = true;
    let state: SimState = { backlog: {} };
    let r = simulate(g, state);
    expect(r.nodes.api.droppedRps).toBe(0);
    expect(r.summary.successRate).toBe(1);
    expect(r.summary.p99Ms).toBeLessThan(250);
    expect(r.nodes.kafka.queue!.growthRps).toBeGreaterThan(0);
    expect(r.summary.bottleneckId).toBe("workers");
    for (let i = 0; i < 10; i++) {
      state = stepState(g, state, r, 1);
      r = simulate(g, state);
    }
    const peak = state.backlog.kafka;
    expect(peak).toBeGreaterThan(50000);
    expect(r.nodes.kafka.queue!.lagSec).toBeGreaterThan(0);

    node(g, "clients").spike = false;
    for (let i = 0; i < 400 && (state.backlog.kafka ?? 0) > 0; i++) {
      r = simulate(g, state);
      // Consumers drain at full capacity while a backlog exists.
      expect(r.nodes.kafka.queue!.consumeRps).toBeCloseTo(r.nodes.kafka.queue!.consumerCapacityRps, 6);
      state = stepState(g, state, r, 1);
    }
    expect(state.backlog.kafka ?? 0).toBe(0);
  });

  it("killing the workers makes the backlog grow without failing producers", () => {
    const g = kill(preset("payments"), "workers");
    const r = simulate(g);
    expect(r.summary.successRate).toBe(1);
    expect(r.nodes.kafka.queue!.growthRps).toBeCloseTo(r.nodes.kafka.servedRps, 6);
    const s = stepState(g, { backlog: {} }, r, 10);
    expect(s.backlog.kafka).toBeCloseTo(r.nodes.kafka.servedRps * 10, 6);
  });
});

describe("routing policies", () => {
  const hetero = (algorithm: "round_robin" | "least_conn"): SimGraph => ({
    nodes: [
      makeNode("client", "c", { config: { rps: 6000, readRatio: 1 } }),
      makeNode("lb", "lb", { config: { algorithm } }),
      makeNode("app", "big", { config: { instances: 4, tier: "large" } }),
      makeNode("app", "small", { config: { instances: 1, tier: "small" } }),
    ],
    edges: [edge("c", "lb"), edge("lb", "big"), edge("lb", "small")],
  });

  it("round-robin overloads the smaller backend", () => {
    const r = simulate(hetero("round_robin"));
    expect(r.nodes.small.inRps).toBeCloseTo(3000);
    expect(r.nodes.small.status).toBe("overloaded");
    expect(r.summary.successRate).toBeLessThan(1);
  });

  it("least-connections balances by capacity", () => {
    const r = simulate(hetero("least_conn"));
    const big = r.nodes.big.inRps;
    const small = r.nodes.small.inRps;
    expect(big / small).toBeCloseTo(capacityRps(nodeOf(hetero("least_conn"), "big")) / capacityRps(nodeOf(hetero("least_conn"), "small")), 6);
    expect(r.summary.successRate).toBe(1);
  });

  it("an API gateway rate limiter sheds load above the limit with 429s", () => {
    const g: SimGraph = {
      nodes: [
        makeNode("client", "c", { config: { rps: 15000, readRatio: 1 } }),
        makeNode("gateway", "gw", { config: { rateLimit: true, limitRps: 10000 } }),
        makeNode("app", "a", { config: { instances: 4, tier: "large" } }),
      ],
      edges: [edge("c", "gw"), edge("gw", "a")],
    };
    const r = simulate(g);
    expect(r.nodes.gw.throttledRps).toBeCloseTo(5000);
    expect(r.nodes.a.inRps).toBeCloseTo(10000);
    expect(r.summary.throttledRps).toBeCloseTo(5000);
    expect(r.summary.failedRps).toBeCloseTo(0, 6);
  });

  it("writes go to a queue when an app has one, else to the primary", () => {
    const r = simulate(preset("payments"));
    expect(r.nodes.kafka.arrivals.write).toBeCloseTo(2700, 6);
    expect(r.nodes.ledger.arrivals.async).toBeCloseTo(2700 * 0.99, 6);
    expect(r.nodes.dlq.arrivals.write).toBeCloseTo(27, 6);
    expect(r.nodes.dlq.status).not.toBe("hot");
  });

  it("workers without a dead-letter queue lose failed messages", () => {
    const g = preset("payments");
    g.edges = g.edges.filter((e) => e.target !== "dlq");
    const r = simulate(g);
    expect(r.summary.asyncLostRps).toBeCloseTo(27, 6);
  });
});

describe("latency", () => {
  it("adds hop latency along the path", () => {
    const r = simulate(setRps(preset("monolith"), 1000));
    expect(r.nodes.clients.e2eP50Ms).toBeCloseTo(r.nodes.app.p50Ms + r.nodes.db.e2eP50Ms, 6);
    expect(r.summary.p99Ms).toBeGreaterThan(r.summary.p50Ms);
  });

  it("queues decouple producer latency from consumer latency", () => {
    const r = simulate(preset("payments"));
    expect(r.nodes.kafka.e2eP99Ms).toBeLessThan(10);
    expect(r.nodes.workers.e2eP50Ms).toBeGreaterThan(r.nodes.kafka.e2eP50Ms);
  });
});

function nodeOf(g: SimGraph, id: string): SimNode {
  return g.nodes.find((n) => n.id === id)!;
}
