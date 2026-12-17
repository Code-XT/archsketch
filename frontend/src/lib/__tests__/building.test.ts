import { describe, expect, it } from "vitest";
import { edge, makeNode, presetById, PRESETS } from "@/engine/presets";
import { autoConnection, connectionProblem } from "../connect";
import { COL_GAP, tidyLayout } from "../layout";

const n = (kind: Parameters<typeof makeNode>[0], id: string) => makeNode(kind, id);

describe("connection rules", () => {
  const app = n("app", "app");
  const db = n("db_primary", "db");
  const q = n("queue", "q");
  const w = n("worker", "w");
  it("allows normal request flow", () => {
    expect(connectionProblem(app, db, [])).toBeNull();
    expect(connectionProblem(q, w, [])).toBeNull();
  });

  it("explains what is wrong", () => {
    expect(connectionProblem(app, n("client", "c"), [])).toMatch(/only sends requests/);
    expect(connectionProblem(n("nosql", "s"), app, [])).toMatch(/doesn't call anything/);
    expect(connectionProblem(app, w, [])).toMatch(/pull messages from a queue/);
    expect(connectionProblem(app, db, [edge("app", "db")])).toMatch(/already connected/);
    expect(connectionProblem(db, app, [edge("app", "db")])).toMatch(/loop/);
  });

  it("auto-connects a new component in the natural direction", () => {
    expect(autoConnection(app, "cache")).toBe("after");
    expect(autoConnection(app, "lb")).toBe("before");
    expect(autoConnection(q, "worker")).toBe("after");
    expect(autoConnection(db, "cdn")).toBeNull();
    expect(autoConnection(null, "cache")).toBeNull();
  });
});

describe("tidy layout", () => {
  it("places every node in columns that follow the request flow", () => {
    for (const p of PRESETS) {
      const g = p.graph();
      const pos = tidyLayout(g);
      expect(Object.keys(pos).sort()).toEqual(g.nodes.map((x) => x.id).sort());
      for (const e of g.edges) {
        expect(pos[e.target].x).toBeGreaterThan(pos[e.source].x);
      }
      // No two nodes on the same spot.
      const spots = new Set(Object.values(pos).map((v) => `${v.x},${v.y}`));
      expect(spots.size).toBe(g.nodes.length);
    }
  });

  it("puts a straight chain on one row", () => {
    const pos = tidyLayout(presetById("monolith")!.graph());
    expect(pos.clients.y).toBe(pos.app.y);
    expect(pos.app.y).toBe(pos.db.y);
    expect(pos.db.x - pos.app.x).toBe(COL_GAP);
  });
});
