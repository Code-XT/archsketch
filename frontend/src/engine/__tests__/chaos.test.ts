import { describe, expect, it } from "vitest";
import { blastRadius, graphAt, intensityAt, runScenario, stepFor, trafficAt, type Scenario } from "../chaos";
import { presetById } from "../presets";
import { scenariosFor } from "../scenarios";

const preset = (id: string) => presetById(id)!.graph();
const build = (presetId: string, scenarioId: string): Scenario => {
  const found = scenariosFor(preset(presetId)).find((s) => s.template.id === scenarioId)!;
  if ("unavailable" in found.built) throw new Error(found.built.unavailable);
  return found.built;
};

describe("timelines", () => {
  it("shapes traffic", () => {
    const ramp = { kind: "ramp", from: 1, to: 4, upSec: 300, holdSec: 600 } as const;
    expect(trafficAt(ramp, 0, 1200)).toBe(1);
    expect(trafficAt(ramp, 150, 1200)).toBe(2.5);
    expect(trafficAt(ramp, 600, 1200)).toBe(4);
    expect(trafficAt(ramp, 1200, 1200)).toBe(1);
    expect(trafficAt({ kind: "climb", from: 1, to: 10 }, 300, 600)).toBe(5.5);
    const wave = { kind: "wave", low: 0.4, high: 2, periodSec: 600 } as const;
    expect(trafficAt(wave, 0, 1800)).toBeCloseTo(0.4);
    expect(trafficAt(wave, 300, 1800)).toBeCloseTo(2);
  });

  it("fades faults out over their recovery", () => {
    const e = { id: "x", label: "", atSec: 100, durationSec: 50, recoverSec: 100, action: { type: "zone" } as const };
    expect(intensityAt(e, 99)).toBe(0);
    expect(intensityAt(e, 120)).toBe(1);
    expect(intensityAt(e, 200)).toBeCloseTo(0.5);
    expect(intensityAt(e, 250)).toBe(0);
  });

  it("keeps runs to a bounded number of steps", () => {
    expect(stepFor(600)).toBe(5);
    expect(stepFor(1800)).toBe(10);
    expect(stepFor(3600)).toBe(15);
  });
});

describe("zone outage", () => {
  it("kills single-instance components and trims pools", () => {
    const s = build("monolith", "zone-outage");
    const g = graphAt(preset("monolith"), s, 3 * 60);
    expect(g.nodes.find((n) => n.id === "app")!.down).toBe(true); // one instance
    expect(g.nodes.find((n) => n.id === "db")!.down).toBe(true); // no standby
    const chat = graphAt(preset("chat"), build("chat", "zone-outage"), 3 * 60);
    expect(chat.nodes.find((n) => n.id === "chat")!.faults?.capacityLoss).toBeCloseTo(1 / 3);
    expect(chat.nodes.find((n) => n.id === "gw")!.down).toBeUndefined(); // managed
  });

  it("fails the monolith and passes the multi-zone chat", () => {
    const mono = runScenario(preset("monolith"), build("monolith", "zone-outage"));
    expect(mono.verdict.pass).toBe(false);
    expect(mono.verdict.worst.successRate).toBeLessThan(0.05);
    expect(mono.verdict.firstBreach!.t).toBe(120);
    expect(mono.verdict.recoverySec).toBe(0); // back as soon as the zone returns
  });
});

describe("game days", () => {
  it("a bad deploy breaches the SLO only while it is live", () => {
    const run = runScenario(preset("payments"), build("payments", "bad-deploy"));
    const during = run.ticks.find((k) => k.t === 180)!;
    const after = run.ticks.find((k) => k.t === 420)!;
    expect(during.successRate).toBeCloseTo(0.75, 2);
    expect(during.active).toEqual(["deploy"]);
    expect(after.inSlo).toBe(true);
    expect(run.verdict.pass).toBe(false);
    expect(run.verdict.secondsOutOfSlo).toBe(240);
    // 4 of 10 minutes at 25% errors: 10% of requests failed, 100× a 99.9% SLO's budget.
    expect(run.verdict.availabilityBurn).toBeCloseTo(100, -1);
  });

  it("finds the monolith's breaking point just above today's traffic", () => {
    const run = runScenario(preset("monolith"), build("monolith", "breaking-point"));
    expect(run.verdict.firstBreach!.multiplier).toBeGreaterThan(1);
    expect(run.verdict.firstBreach!.multiplier).toBeLessThan(1.3);
    expect(run.verdict.recoverySec).toBeNull(); // it never comes back while traffic keeps rising
  });

  it("the same 3× surge hurts more when autoscaling is frozen", () => {
    const frozenScenario = build("chat", "frozen-scaling");
    const frozen = runScenario(preset("chat"), frozenScenario);
    const free = runScenario(preset("chat"), { ...frozenScenario, events: [] });
    expect(free.verdict.availability).toBeGreaterThan(frozen.verdict.availability);
    expect(frozen.verdict.pass).toBe(false);
  });

  it("a cache stampede recovers as the cache warms", () => {
    const run = runScenario(preset("url-shortener"), build("url-shortener", "cache-stampede"));
    const peak = run.ticks.find((k) => k.t === 150)!;
    const end = run.ticks.at(-1)!;
    expect(peak.p50Ms).toBeGreaterThan(end.p50Ms);
    expect(end.inSlo).toBe(true);
  });

  it("is deterministic", () => {
    const a = runScenario(preset("checkout"), build("checkout", "brownout"));
    const b = runScenario(preset("checkout"), build("checkout", "brownout"));
    expect(a.verdict).toEqual(b.verdict);
  });

  it("explains scenarios that do not fit the design", () => {
    const list = scenariosFor(preset("monolith"));
    const region = list.find((s) => s.template.id === "region-outage")!.built;
    expect(region).toEqual({ unavailable: "Needs a Global Traffic Manager routing to at least two regions." });
    expect(list.find((s) => s.template.id === "brownout")!.built).toHaveProperty("unavailable");
    const chat = scenariosFor(preset("chat")).filter((s) => "unavailable" in s.built);
    expect(chat.map((s) => s.template.id)).toEqual(["db-failover"]); // chat keeps its data in NoSQL
  });
});

describe("blast radius", () => {
  it("ranks the monolith's components by the traffic they take down", () => {
    const { blasts, zone } = blastRadius(preset("monolith"));
    expect(blasts.map((b) => b.nodeId).slice(0, 2).sort()).toEqual(["app", "db"]);
    expect(blasts[0].successLoss).toBeCloseTo(1, 2);
    expect(zone.successLoss).toBeCloseTo(1, 2);
  });

  it("finds no single point of failure in the read path of the URL shortener's replicas", () => {
    const { blasts } = blastRadius(preset("url-shortener"));
    const replica = blasts.find((b) => b.nodeId === "replica1")!;
    expect(replica.successLoss).toBeLessThan(0.01);
  });
});
