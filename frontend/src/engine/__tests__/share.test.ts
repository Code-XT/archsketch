import { describe, expect, it } from "vitest";
import { PRESETS, presetById } from "../presets";
import { sanitizeGraph } from "../schema";
import { decodeGraph, encodeGraph } from "../share";
import { simulate } from "../simulate";
import type { SimGraph, SimNode } from "../types";

describe("share codec", () => {
  it.each(PRESETS.map((p) => [p.id, p]))("round-trips the %s preset", async (_id, p) => {
    const g = p.graph();
    g.nodes[0].spike = true;
    g.nodes[1].down = true;
    const encoded = await encodeGraph(g);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    const back = await decodeGraph(encoded);
    expect(back).toEqual(JSON.parse(JSON.stringify(g)));
  });

  it("is compact enough for a URL", async () => {
    const encoded = await encodeGraph(PRESETS[2].graph());
    expect(encoded.length).toBeLessThan(1500);
  });

  it("returns null for garbage, tampering and wrong versions", async () => {
    expect(await decodeGraph("")).toBeNull();
    expect(await decodeGraph("not base64!!")).toBeNull();
    expect(await decodeGraph("AAAA")).toBeNull();
    const encoded = await encodeGraph(PRESETS[0].graph());
    expect(await decodeGraph(encoded.slice(0, -6))).toBeNull();
  });

  it("refuses decompression bombs", async () => {
    // ~5 MB of zeros compresses to a few KB.
    const big = new TextEncoder().encode(JSON.stringify({ v: 1, n: [], e: [], pad: "0".repeat(5_000_000) }));
    const stream = new Blob([big]).stream().pipeThrough(new CompressionStream("deflate-raw"));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    const encoded = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(encoded.length).toBeLessThan(64 * 1024);
    expect(await decodeGraph(encoded)).toBeNull();
  });
});

describe("chaos in saved and shared designs", () => {
  const chaotic = (): SimGraph => {
    const g = presetById("monolith")!.graph();
    g.nodes[1] = { ...g.nodes[1], faults: { errorRate: 0.2, pauseMs: 300 } } as SimNode;
    g.edges[1] = { ...g.edges[1], faults: { latencyMs: 120, cut: true } };
    g.chaos = { trafficMultiplier: 2, scalingFrozen: true };
    g.slo = { availability: 0.9995, p99Ms: 250 };
    return g;
  };

  it("round-trips faults, global chaos and the SLO through a link", async () => {
    const g = chaotic();
    const back = (await decodeGraph(await encodeGraph(g)))!;
    expect(back.nodes[1].faults).toEqual({ errorRate: 0.2, pauseMs: 300 });
    expect(back.edges[1].faults).toEqual({ latencyMs: 120, cut: true });
    expect(back.chaos).toEqual({ trafficMultiplier: 2, scalingFrozen: true });
    expect(back.slo).toEqual({ availability: 0.9995, p99Ms: 250 });
    expect(simulate(back).summary).toEqual(simulate(g).summary);
  });

  it("drops faults that do not apply and clamps the rest", () => {
    const g = sanitizeGraph({
      nodes: [{ id: "a", kind: "db_primary", label: "DB", config: {}, faults: { readOnly: true, errorRate: 0.5, slowdown: 99 } }],
      edges: [],
      chaos: { trafficMultiplier: 500, evil: true },
      slo: { availability: 2, p99Ms: 1 },
    })!;
    expect(g.nodes[0].faults).toEqual({ readOnly: true, slowdown: 20 });
    expect(g.chaos).toEqual({ trafficMultiplier: 20 });
    expect(g.slo).toEqual({ availability: 0.99999, p99Ms: 10 });
  });
});
