import { describe, expect, it } from "vitest";
import { fmtMultiple, headroom, insight, loadCurve, previewFix, scaleLoad } from "../analysis";
import { auditGraph } from "../audit";
import { presetById } from "../presets";
import { simulate } from "../simulate";
import type { SimGraph } from "../types";

const preset = (id: string) => presetById(id)!.graph();

describe("headroom", () => {
  it("finds where the monolith breaks just above today's 5k rps", () => {
    const h = headroom(preset("monolith"));
    expect(h.todayRps).toBe(5000);
    expect(h.breaksAt).toBeGreaterThan(1);
    expect(h.breaksAt).toBeLessThan(1.25);
    expect(h.limitId).toBe("db");
  });

  it("is below 1 for a design already failing", () => {
    const g = scaleLoad(preset("monolith"), 2);
    const h = headroom(g);
    expect(h.breaksAt).toBeLessThan(1);
    expect(h.breaksAt).toBeGreaterThan(0.4);
  });

  it("is null when the design holds past 10x", () => {
    const g = scaleLoad(preset("monolith"), 0.01);
    expect(headroom(g).breaksAt).toBeNull();
  });

  it("is consistent with the simulation on either side", () => {
    const g = preset("url-shortener");
    const h = headroom(g);
    expect(h.breaksAt).not.toBeNull();
    const below = simulate(scaleLoad(g, h.breaksAt! * 0.97)).summary;
    const above = simulate(scaleLoad(g, h.breaksAt! * 1.03)).summary;
    expect(below.successRate >= 0.99 && below.p99Ms <= 1000).toBe(true);
    expect(above.successRate < 0.99 || above.p99Ms > 1000).toBe(true);
  });
});

describe("load curve", () => {
  it("degrades monotonically as load rises", () => {
    const pts = loadCurve(preset("monolith"));
    expect(pts[0].multiplier).toBeCloseTo(0.1);
    expect(pts.at(-1)!.multiplier).toBeCloseTo(3);
    for (let i = 1; i < pts.length; i++) {
      expect(pts[i].successRate).toBeLessThanOrEqual(pts[i - 1].successRate + 1e-9);
      expect(pts[i].rps).toBeGreaterThan(pts[i - 1].rps);
    }
    expect(pts.at(-1)!.successRate).toBeLessThan(0.5);
  });
});

describe("fix previews and insight", () => {
  it("previews the Redis fix on the monolith", () => {
    const g = preset("monolith");
    const audit = auditGraph(g);
    const cache = audit.findings.find((f) => f.rule === "missing-cache")!;
    const p = previewFix(g, cache.fix!);
    expect(p.p99After).toBeLessThan(p.p99Before * 0.7);
    expect(p.costAfter).toBeGreaterThan(p.costBefore);
  });

  it("explains a healthy design with its headroom", () => {
    const g = preset("payments");
    const r = simulate(g);
    const i = insight(g, r, headroom(g), null, {});
    expect(i.tone).toBe("good");
    expect(i.headline).toMatch(/^Healthy at 3\.0k req\/s and holds up to [\d.]+× today's traffic/);
  });

  it("names the failure and recommends the fix that helps most", () => {
    const g = scaleLoad(preset("monolith"), 1.6);
    const r = simulate(g);
    const audit = auditGraph(g, r);
    const previews = Object.fromEntries(audit.findings.filter((f) => f.fix).map((f) => [f.id, previewFix(g, f.fix!, r)]));
    const i = insight(g, r, null, audit, previews);
    expect(i.tone).toBe("bad");
    expect(i.headline).toMatch(/of requests fail: Postgres is overloaded/);
    expect(i.next).toBeDefined();
    expect(i.next!.preview.successAfter).toBeGreaterThan(i.next!.preview.successBefore);
  });

  it("warns about a slow tail even when nothing fails", () => {
    const g = preset("chat");
    const r = simulate(g);
    expect(r.summary.successRate).toBeGreaterThan(0.99);
    const i = insight(g, r, headroom(g), null, {});
    expect(i.tone).toBe("warn");
    expect(i.headline).toMatch(/^Works at 26k req\/s, but the slowest 1% take \d+ ms\. It holds up to/);
  });

  it("guides an empty or unconnected canvas", () => {
    const empty: SimGraph = { nodes: [], edges: [] };
    expect(insight(empty, simulate(empty), null, null, {}).tone).toBe("empty");
    const lone = scaleLoad(preset("monolith"), 1);
    lone.edges = [];
    expect(insight(lone, simulate(lone), null, null, {}).headline).toMatch(/No traffic is flowing/);
  });

  it("formats multiples readably", () => {
    expect(fmtMultiple(1.104)).toBe("1.10×");
    expect(fmtMultiple(3.27)).toBe("3.3×");
    expect(fmtMultiple(12.4)).toBe("12×");
  });
});

describe("insight with injected faults", () => {
  it("names the fault instead of blaming load, and flags headroom as load-independent", () => {
    const g = presetById("monolith")!.graph();
    const app = g.nodes.find((n) => n.kind === "app")!;
    app.faults = { errorRate: 0.3 };
    const r = simulate(g);
    const room = headroom(g);
    expect(room.anyLoad).toBe(true);
    const i = insight(g, r, room, null, {});
    expect(i.tone).toBe("bad");
    expect(i.headline).toContain("injected fault");
    expect(i.headline).toContain("30% errors");
    expect(i.headline).not.toContain("overloaded");
  });
});
