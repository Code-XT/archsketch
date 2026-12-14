import { describe, expect, it } from "vitest";
import { auditGraph } from "../audit";
import { capacityRps, simulate } from "../simulate";
import { hotShardShare } from "../catalog";
import { edge, makeNode, presetById } from "../presets";
import type { CallMode, ExternalConfig, NoSqlConfig, SimGraph } from "../types";

/** clients → api → two third-party APIs (40 ms and 100 ms, no errors, no quota). */
function fanout(calls: CallMode): SimGraph {
  const api = (id: string, latencyMs: number) =>
    makeNode("external", id, { config: { latencyMs, errorRate: 0, quotaRps: 0, retries: 0 } });
  return {
    nodes: [
      makeNode("client", "c", { config: { rps: 1000, readRatio: 1 } }),
      makeNode("app", "api", { config: { instances: 4, tier: "large", calls } }),
      api("fast", 40),
      api("slow", 100),
    ],
    edges: [edge("c", "api"), edge("api", "fast"), edge("api", "slow")],
  };
}

describe("service fan-out", () => {
  it("split divides traffic, fan-out sends every request to every service", () => {
    const split = simulate(fanout("split"));
    expect(split.nodes.fast.inRps).toBeCloseTo(500);
    expect(split.nodes.slow.inRps).toBeCloseTo(500);
    const par = simulate(fanout("parallel"));
    expect(par.nodes.fast.inRps).toBeCloseTo(1000);
    expect(par.nodes.slow.inRps).toBeCloseTo(1000);
  });

  it("parallel calls cost the slowest call, sequential calls add up", () => {
    const own = simulate(fanout("parallel")).nodes.api.p50Ms;
    const par = simulate(fanout("parallel")).nodes.api.e2eP50Ms - own;
    const seq = simulate(fanout("sequential")).nodes.api.e2eP50Ms - own;
    const split = simulate(fanout("split")).nodes.api.e2eP50Ms - own;
    expect(par).toBeCloseTo(100, 0);
    expect(seq).toBeCloseTo(140, 0);
    expect(split).toBeCloseTo(70, 0);
  });

  it("a down service fails every fanned-out request instead of being routed around", () => {
    const g = fanout("parallel");
    g.nodes.find((n) => n.id === "slow")!.down = true;
    expect(simulate(g).summary.successRate).toBeCloseTo(0);
    const s = fanout("split");
    s.nodes.find((n) => n.id === "slow")!.down = true;
    expect(simulate(s).summary.successRate).toBeCloseTo(1);
  });

  it("fanned-out failures compound independently", () => {
    const g = fanout("parallel");
    for (const n of g.nodes) if (n.kind === "external") (n.config as ExternalConfig).errorRate = 0.1;
    // Each call fails 10% of the time; the request survives only if both succeed.
    expect(simulate(g).summary.successRate).toBeCloseTo(0.81, 3);
  });
});

describe("third-party API", () => {
  const graph = (cfg: Partial<ExternalConfig>, rps = 1000): SimGraph => ({
    nodes: [
      makeNode("client", "c", { config: { rps, readRatio: 1 } }),
      makeNode("external", "x", { config: { latencyMs: 100, errorRate: 0, quotaRps: 0, retries: 0, ...cfg } }),
    ],
    edges: [edge("c", "x")],
  });

  it("retries hide errors at the cost of extra calls", () => {
    const r = simulate(graph({ errorRate: 0.1, retries: 2 }));
    expect(r.summary.successRate).toBeCloseTo(1 - 0.1 ** 3, 6);
    expect(r.nodes.x.external!.attemptsRps).toBeCloseTo(1000 * (1 + 0.1 + 0.01), 3);
  });

  it("over quota, retries amplify the overload instead of fixing it", () => {
    const noRetry = simulate(graph({ quotaRps: 500 }));
    expect(noRetry.summary.successRate).toBeCloseTo(0.5, 3);
    const retry = simulate(graph({ quotaRps: 500, retries: 3 }));
    expect(retry.nodes.x.external!.attemptsRps).toBeGreaterThan(1500);
    expect(retry.nodes.x.status).toBe("overloaded");
    const finding = auditGraph(graph({ quotaRps: 500, retries: 3 })).findings.find((f) => f.rule === "api-quota");
    expect(finding?.severity).toBe("critical");
  });

  it("is reported for retry storms below the quota", () => {
    const f = auditGraph(graph({ errorRate: 0.2, retries: 3 })).findings.find((x) => x.rule === "retry-storm");
    expect(f?.fix?.ops).toEqual([{ op: "update", id: "x", config: { retries: 1 } }]);
  });
});

describe("NoSQL store", () => {
  const store = (cfg: Partial<NoSqlConfig>) => makeNode("nosql", "db", { config: { replication: 3, tier: "medium", ...cfg } });

  it("adds capacity with shards while keys are spread evenly", () => {
    const four = capacityRps(store({ shards: 4, hotKeySkew: 0 }), "read");
    const sixteen = capacityRps(store({ shards: 16, hotKeySkew: 0 }), "read");
    expect(sixteen / four).toBeCloseTo(4, 1);
  });

  it("a hot key caps capacity however many shards are added", () => {
    const a = capacityRps(store({ shards: 8, hotKeySkew: 0.5 }), "read");
    const b = capacityRps(store({ shards: 128, hotKeySkew: 0.5 }), "read");
    expect(b / a).toBeLessThan(1.2);
    expect(hotShardShare({ shards: 128, hotKeySkew: 0.5 })).toBeGreaterThan(0.5);
  });

  it("writes cost one unit per copy, reads use any copy", () => {
    const n = store({ shards: 4, hotKeySkew: 0 });
    expect(capacityRps(n, "read") / capacityRps(n, "write")).toBeCloseTo(3, 5);
  });

  it("takes reads and writes from a service like a database", () => {
    const g: SimGraph = {
      nodes: [makeNode("client", "c", { config: { rps: 1000, readRatio: 0.7 } }), makeNode("app", "a"), store({ shards: 4 })],
      edges: [edge("c", "a"), edge("a", "db")],
    };
    const m = simulate(g).nodes.db;
    expect(m.arrivals.read).toBeCloseTo(700);
    expect(m.arrivals.write).toBeCloseTo(300);
  });
});

describe("checkout preset", () => {
  it("is healthy at normal traffic and breaks at the provider and the hot shard in a flash sale", () => {
    const g = presetById("checkout")!.graph();
    const normal = simulate(g);
    expect(normal.summary.successRate).toBeGreaterThan(0.999);
    for (const n of g.nodes) if (n.kind === "client") n.spike = true;
    const flash = simulate(g);
    expect(flash.summary.successRate).toBeLessThan(0.6);
    expect(flash.nodes.payments.status).toBe("overloaded");
    expect(flash.nodes["inventory-db"].status).toBe("overloaded");
    const rules = auditGraph(g, flash).findings.map((f) => f.rule);
    expect(rules).toEqual(expect.arrayContaining(["api-quota", "hot-partition"]));
  });
});
