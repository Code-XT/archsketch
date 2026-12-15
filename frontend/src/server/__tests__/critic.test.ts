import { describe, expect, it, vi } from "vitest";
import { SPECS } from "@/engine/catalog";
import { presetById } from "@/engine/presets";
import { sanitizeGraph } from "@/engine/schema";
import { critique, parseCritique } from "../critic";

const graph = () => presetById("monolith")!.graph();
const groqReply = (content: string) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const geminiReply = (text: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
const good = JSON.stringify({
  summary: "The single Postgres is the bottleneck.",
  recommendations: [
    {
      title: "Add a cache",
      severity: "critical",
      detail: "Cache reads.",
      ops: [
        { op: "add", node: { id: "redis-ai", kind: "cache", label: "Redis" } },
        { op: "connect", source: "app", target: "redis-ai" },
      ],
    },
    { title: "Bogus fix", severity: "warning", detail: "x", ops: [{ op: "add", node: { id: "x", kind: "mainframe" } }] },
  ],
});

describe("critique", () => {
  it("falls back to the offline audit when no key is configured", async () => {
    const f = vi.fn();
    const r = await critique(graph(), {}, f as never);
    expect(f).not.toHaveBeenCalled();
    expect(r.source).toBe("offline");
    expect(r.recommendations.length).toBe(r.audit.findings.length);
    expect(r.notice).toMatch(/GROQ_API_KEY/);
  });

  it("uses Groq when configured and keeps only valid fixes", async () => {
    const f = vi.fn(async () => groqReply(good));
    const r = await critique(graph(), { GROQ_API_KEY: "gsk_test" }, f as never);
    expect(r.source).toBe("groq");
    expect(r.recommendations[0].fix?.ops).toHaveLength(2);
    expect(r.recommendations[1].fix).toBeUndefined();
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer gsk_test");
    expect(String(init.body)).not.toContain("gsk_test");
  });

  it("falls back from a failing Groq to Gemini, then to offline", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
      .mockResolvedValueOnce(geminiReply(good));
    const r = await critique(graph(), { GROQ_API_KEY: "a", GEMINI_API_KEY: "b" }, f as never);
    expect(r.source).toBe("gemini");
    const [url, init] = f.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toContain("generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("b");

    const g = vi.fn().mockRejectedValue(new Error("network down"));
    const off = await critique(graph(), { GROQ_API_KEY: "a", GEMINI_API_KEY: "b" }, g as never);
    expect(off.source).toBe("offline");
    expect(off.notice).toMatch(/could not be reached/);
  });

  it("treats unparseable model output as a failure", async () => {
    const f = vi.fn(async () => groqReply("I think you should add a cache."));
    const r = await critique(graph(), { GROQ_API_KEY: "a" }, f as never);
    expect(r.source).toBe("offline");
  });

  it("rejects an unsafe Gemini model name instead of building a URL from it", async () => {
    const f = vi.fn();
    const r = await critique(graph(), { GEMINI_API_KEY: "b", GEMINI_MODEL: "../../evil?x=" }, f as never);
    expect(f).not.toHaveBeenCalled();
    expect(r.source).toBe("offline");
  });
});

describe("parseCritique", () => {
  it("extracts JSON wrapped in prose or code fences", () => {
    const p = parseCritique("```json\n" + good + "\n```", graph());
    expect(p?.recommendations).toHaveLength(2);
  });

  it("normalises unknown severities and clips long text", () => {
    const p = parseCritique(
      JSON.stringify({ summary: "s", recommendations: [{ title: "t".repeat(500), severity: "apocalyptic", detail: "d" }] }),
      graph(),
    );
    expect(p!.recommendations[0].severity).toBe("info");
    expect(p!.recommendations[0].title.length).toBe(140);
  });

  it("returns null for the wrong shape", () => {
    expect(parseCritique('{"foo": 1}', graph())).toBeNull();
    expect(parseCritique("not json", graph())).toBeNull();
  });
});

describe("sanitizeGraph", () => {
  it("round-trips a preset", () => {
    const g = graph();
    expect(sanitizeGraph(JSON.parse(JSON.stringify(g)))).toEqual(JSON.parse(JSON.stringify(g)));
  });

  it("clamps configs, drops unknown keys and dangling edges", () => {
    const g = sanitizeGraph({
      nodes: [
        { id: "c", kind: "client", label: "C", config: { rps: 9e9, evil: "<script>" } },
        { id: "a", kind: "app", label: "A", config: { instances: -5 } },
      ],
      edges: [
        { id: "e1", source: "c", target: "a" },
        { id: "e2", source: "c", target: "ghost" },
      ],
    })!;
    expect(g.nodes[0].config).toMatchObject({ rps: 200000 });
    expect("evil" in g.nodes[0].config).toBe(false);
    expect(g.nodes[1].config).toMatchObject({ instances: 1 });
    expect(g.edges).toHaveLength(1);
  });

  it("survives prototype-named config keys", () => {
    const g = sanitizeGraph(
      JSON.parse('{"nodes":[{"id":"a","kind":"app","config":{"constructor":1,"__proto__":{"x":1},"toString":"y"}}],"edges":[]}'),
    )!;
    expect(g.nodes[0].config).toEqual(SPECS.app.defaults);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it("rejects unknown kinds, bad ids, duplicates and oversized graphs", () => {
    expect(sanitizeGraph({ nodes: [{ id: "x", kind: "mainframe" }], edges: [] })).toBeNull();
    expect(sanitizeGraph({ nodes: [{ id: "a b", kind: "app" }], edges: [] })).toBeNull();
    expect(sanitizeGraph({ nodes: [{ id: "a", kind: "app" }, { id: "a", kind: "app" }], edges: [] })).toBeNull();
    expect(sanitizeGraph({ nodes: Array.from({ length: 500 }, (_, i) => ({ id: `n${i}`, kind: "app" })), edges: [] })).toBeNull();
    expect(sanitizeGraph("nope")).toBeNull();
  });
});
