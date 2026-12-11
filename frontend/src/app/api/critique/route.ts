import { NextResponse, type NextRequest } from "next/server";
import { sanitizeGraph } from "@/engine/schema";
import { configuredProviders, critique } from "@/server/critic";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 256 * 1024;
const WINDOW_MS = 60_000;
const MAX_PER_CLIENT = 8;
/** Ceiling for the whole instance: protects CPU and the free-tier LLM quota even if client keys are spoofed. */
const MAX_GLOBAL = 60;
const MAX_TRACKED_CLIENTS = 5000;
const hits = new Map<string, number[]>();
let global: number[] = [];

/**
 * Proxy headers are only trustworthy behind a proxy that overwrites them. Vercel does;
 * a bare `next start` (e.g. docker-compose) does not, so there every caller shares one bucket.
 */
function clientKey(req: NextRequest): string {
  const trusted = process.env.VERCEL === "1" || process.env.TRUST_PROXY === "true";
  if (!trusted) return "untrusted";
  return req.headers.get("x-real-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

/** Best-effort, per-instance limiter (use a platform firewall for hard limits). */
function rateLimited(key: string): boolean {
  const now = Date.now();
  global = global.filter((t) => now - t < WINDOW_MS);
  if (global.length >= MAX_GLOBAL) return true;
  if (!hits.has(key) && hits.size >= MAX_TRACKED_CLIENTS) {
    for (const [k, v] of hits) if (v.every((t) => now - t >= WINDOW_MS)) hits.delete(k);
    if (hits.size >= MAX_TRACKED_CLIENTS) return true; // fail closed instead of growing without bound
  }
  const recent = (hits.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_CLIENT) {
    hits.set(key, recent);
    return true;
  }
  recent.push(now);
  hits.set(key, recent);
  global.push(now);
  return false;
}

/** Reads at most `limit` bytes; returns null if the body is larger (works for chunked uploads too). */
async function readBody(req: NextRequest, limit: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const noStore = { "Cache-Control": "no-store" };

const env = () => ({
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  GROQ_MODEL: process.env.GROQ_MODEL,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  GEMINI_MODEL: process.env.GEMINI_MODEL,
});

export function GET() {
  return NextResponse.json({ providers: configuredProviders(env()) }, { headers: noStore });
}

export async function POST(req: NextRequest) {
  if (rateLimited(clientKey(req))) {
    return NextResponse.json(
      { error: "Too many reviews. Wait a minute and try again." },
      { status: 429, headers: { ...noStore, "Retry-After": "60" } },
    );
  }
  if (Number(req.headers.get("content-length") ?? "0") > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Architecture is too large to review." }, { status: 413, headers: noStore });
  }
  const text = await readBody(req, MAX_BODY_BYTES);
  if (text === null) {
    return NextResponse.json({ error: "Architecture is too large to review." }, { status: 413, headers: noStore });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return NextResponse.json({ error: "Request body must be JSON." }, { status: 400, headers: noStore });
  }
  const graph = sanitizeGraph((body as { graph?: unknown } | null)?.graph);
  if (!graph) {
    return NextResponse.json({ error: "The architecture could not be read." }, { status: 400, headers: noStore });
  }
  try {
    const review = await critique(graph, env());
    return NextResponse.json(review, { headers: noStore });
  } catch (err) {
    console.error("[critic] review failed:", err instanceof Error ? err.message.slice(0, 120) : "unknown");
    return NextResponse.json({ error: "The review failed. Try again." }, { status: 500, headers: noStore });
  }
}
