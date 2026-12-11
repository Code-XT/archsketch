import { describe, expect, it } from "vitest";
import { auditGraph } from "../audit";
import { applyPatch, validateOps } from "../patch";
import { edge, makeNode, presetById } from "../presets";
import { simulate } from "../simulate";
import type { SimGraph } from "../types";

const preset = (id: string) => presetById(id)!.graph();
const rules = (g: SimGraph) => auditGraph(g).findings.map((f) => f.id);

describe("SPOF detector", () => {
  it("flags the single app server and the standby-less database in the monolith", () => {
    const r = auditGraph(preset("monolith"));
    const spofs = r.findings.filter((f) => f.rule === "spof");
    expect(spofs.map((f) => f.nodeIds[0]).sort()).toEqual(["app", "db"]);
    expect(spofs.every((f) => f.severity === "critical")).toBe(true);
  });

  it("does not flag components with internal redundancy", () => {
    const ids = rules(preset("url-shortener"));
    expect(ids.filter((id) => id.startsWith("spof:"))).toEqual([]);
  });

  it("does not flag one replica among several (traffic fails over)", () => {
    const g = preset("url-shortener");
    const ids = rules(g);
    expect(ids).not.toContain("spof:replica1");
  });

  it("detects a load-bearing cache whose loss would stampede the database", () => {
    const g = preset("url-shortener");
    for (const n of g.nodes) if (n.kind === "cache") n.config.replicas = 0;
    for (const n of g.nodes) if (n.kind === "db_replica") n.config.tier = "small";
    const f = auditGraph(g).findings.find((x) => x.id === "spof:redis");
    expect(f).toBeDefined();
    expect(f!.title).toMatch(/load-bearing/);
  });

  it("finds a structural cut vertex in a chain", () => {
    const g: SimGraph = {
      nodes: [
        makeNode("client", "c", { config: { rps: 500 } }),
        makeNode("lb", "lb"),
        makeNode("app", "a", { config: { instances: 3 } }),
        makeNode("queue", "q", { config: { brokers: 1 } }),
        makeNode("worker", "w"),
      ],
      edges: [edge("c", "lb"), edge("lb", "a"), edge("a", "q"), edge("q", "w")],
    };
    const ids = rules(g);
    expect(ids).toContain("spof:q");
    expect(ids).not.toContain("spof:a");
    expect(ids).not.toContain("spof:lb"); // managed load balancers are multi-AZ
  });

  it("reports nothing for an idle graph", () => {
    expect(auditGraph({ nodes: [], edges: [] }).findings).toEqual([]);
  });
});

describe("bottleneck rules", () => {
  it("monolith: hot database, missing cache, sync writes, no rate limiter", () => {
    const ids = rules(preset("monolith"));
    expect(ids).toEqual(
      expect.arrayContaining(["hot:db", "nocache:db", "syncwrite:db", "ratelimit:clients"]),
    );
  });

  it("flags an overloaded node as critical with a scaling fix that relieves it", () => {
    const g = preset("monolith");
    for (const n of g.nodes) if (n.kind === "client") n.config.rps = 7000;
    const f = auditGraph(g).findings.find((x) => x.id === "overload:db")!;
    expect(f.severity).toBe("critical");
    const fixed = applyPatch(g, f.fix!.ops);
    expect(simulate(fixed).nodes.db.demand).toBeLessThan(0.7);
  });

  it("flags a queue that is falling behind and scales its consumers", () => {
    const g = preset("payments");
    for (const n of g.nodes) if (n.kind === "client") n.spike = true;
    const f = auditGraph(g).findings.find((x) => x.rule === "queue-backlog")!;
    expect(f).toBeDefined();
    const fixed = applyPatch(g, f.fix!.ops);
    expect(simulate(fixed).nodes.kafka.queue!.growthRps).toBeLessThanOrEqual(0.5);
  });

  it("flags workers without a dead-letter queue", () => {
    const g = preset("payments");
    g.edges = g.edges.filter((e) => e.target !== "dlq");
    const f = auditGraph(g).findings.find((x) => x.rule === "missing-dlq")!;
    const fixed = applyPatch(g, f.fix!.ops);
    expect(simulate(fixed).summary.asyncLostRps).toBe(0);
  });

  it("flags round-robin across uneven pools", () => {
    const g: SimGraph = {
      nodes: [
        makeNode("client", "c", { config: { rps: 500 } }),
        makeNode("lb", "lb", { config: { algorithm: "round_robin" } }),
        makeNode("app", "big", { config: { instances: 4, tier: "large" } }),
        makeNode("app", "small", { config: { instances: 2, tier: "small" } }),
      ],
      edges: [edge("c", "lb"), edge("lb", "big"), edge("lb", "small")],
    };
    expect(rules(g)).toContain("rr:lb");
  });

  it("flags and removes cycles", () => {
    const g: SimGraph = {
      nodes: [makeNode("client", "c", { config: { rps: 100 } }), makeNode("app", "a"), makeNode("app", "b")],
      edges: [edge("c", "a"), edge("a", "b"), edge("b", "a")],
    };
    const f = auditGraph(g).findings.find((x) => x.rule === "cycle")!;
    expect(applyPatch(g, f.fix!.ops).edges.map((e) => e.id)).toEqual(["e-c-a", "e-a-b"]);
  });
});

describe("auto-fix", () => {
  it("adding the suggested cache relieves the monolith database", () => {
    const g = preset("monolith");
    const f = auditGraph(g).findings.find((x) => x.rule === "missing-cache")!;
    const fixed = applyPatch(g, f.fix!.ops);
    expect(fixed.nodes.some((n) => n.kind === "cache")).toBe(true);
    expect(simulate(fixed).nodes.db.demand).toBeLessThan(simulate(g).nodes.db.demand * 0.6);
  });

  it("inserting a rate-limited gateway keeps the graph connected", () => {
    const g = preset("monolith");
    const f = auditGraph(g).findings.find((x) => x.rule === "missing-rate-limit")!;
    const fixed = applyPatch(g, f.fix!.ops);
    const r = simulate(fixed);
    expect(r.summary.successRate).toBeGreaterThan(0.99);
    expect(fixed.edges.some((e) => e.source === "clients" && e.target === "app")).toBe(false);
    expect(Object.values(r.nodes).some((m) => m.kind === "gateway" && m.inRps > 0)).toBe(true);
  });

  it("applying every fix repeatedly turns the monolith into an A-grade design", () => {
    let g = preset("monolith");
    const before = auditGraph(g).score;
    for (let round = 0; round < 6; round++) {
      const fixes = auditGraph(g).findings.filter((f) => f.fix);
      if (!fixes.length) break;
      g = applyPatch(g, fixes[0].fix!.ops);
    }
    const after = auditGraph(g);
    expect(after.score).toBeGreaterThan(before);
    expect(after.findings.filter((f) => f.severity === "critical")).toEqual([]);
    expect(simulate(g).summary.successRate).toBe(1);
  });

  it("places new nodes next to their neighbours without overlapping", () => {
    const g = preset("monolith");
    const fixed = applyPatch(g, [
      { op: "add", node: { id: "r1", kind: "cache" } },
      { op: "connect", source: "app", target: "r1" },
    ]);
    const r1 = fixed.nodes.find((n) => n.id === "r1")!;
    expect(r1.position).toBeDefined();
    for (const n of fixed.nodes) {
      if (n.id === "r1") continue;
      const overlap = Math.abs(n.position!.x - r1.position!.x) < 190 && Math.abs(n.position!.y - r1.position!.y) < 95;
      expect(overlap).toBe(false);
    }
  });
});

describe("validateOps (untrusted fixes)", () => {
  const g = preset("monolith");

  it("accepts and sanitises a valid patch", () => {
    const ops = validateOps(g, [
      { op: "update", id: "db", config: { tier: "large", storageGb: 1e12, bogus: 1 } },
      { op: "add", node: { id: "cache-1", kind: "cache", label: "<b>Redis</b>" } },
      { op: "connect", source: "app", target: "cache-1" },
    ]);
    expect(ops).not.toBeNull();
    const out = applyPatch(g, ops!);
    const db = out.nodes.find((n) => n.id === "db")!;
    expect(db.config).toMatchObject({ tier: "large", storageGb: 65536 });
    expect("bogus" in db.config).toBe(false);
    expect(out.nodes.find((n) => n.id === "cache-1")!.label).toBe("bRedis/b");
  });

  it.each([
    ["not an array", { op: "update" }],
    ["empty", []],
    ["unknown op", [{ op: "drop_table", id: "db" }]],
    ["unknown node", [{ op: "update", id: "nope", config: {} }]],
    ["unknown kind", [{ op: "add", node: { id: "x", kind: "mainframe" } }]],
    ["duplicate id", [{ op: "add", node: { id: "db", kind: "cache" } }]],
    ["bad id", [{ op: "add", node: { id: "../../etc", kind: "cache" } }]],
    ["edge into a client", [{ op: "connect", source: "app", target: "clients" }]],
    ["self loop", [{ op: "connect", source: "app", target: "app" }]],
    ["too many ops", Array.from({ length: 30 }, () => ({ op: "update", id: "db", config: {} }))],
    ["config array", [{ op: "update", id: "db", config: [1, 2] }]],
  ])("rejects %s", (_name, raw) => {
    expect(validateOps(g, raw)).toBeNull();
  });

  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "ignores the prototype key %s instead of throwing",
    (key) => {
      const raw = JSON.parse(`[{"op":"update","id":"db","config":{"${key}":"x","tier":"large"}}]`);
      const ops = validateOps(g, raw)!;
      expect(ops).not.toBeNull();
      const out = applyPatch(g, ops);
      expect(out.nodes.find((n) => n.id === "db")!.config).toMatchObject({ tier: "large" });
      expect(Object.hasOwn(out.nodes.find((n) => n.id === "db")!.config, key)).toBe(false);
    },
  );
});
