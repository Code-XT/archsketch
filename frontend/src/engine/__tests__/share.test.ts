import { describe, expect, it } from "vitest";
import { PRESETS } from "../presets";
import { decodeGraph, encodeGraph } from "../share";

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
