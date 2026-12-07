import { NextResponse, type NextRequest } from "next/server";
import { sanitizeGraph } from "@/engine/schema";
import { configuredProviders, critique } from "@/server/critic";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 256 * 1024;
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 8;
const hits = new Map<string, number[]>();

/** Best-effort per-instance limiter: keeps free-tier LLM quotas from being drained by one client. */
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (v.every((t) => now - t >= WINDOW_MS)) hits.delete(k);
  }
  return recent.length > MAX_PER_WINDOW;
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
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "local";
  if (rateLimited(ip)) {
    return NextResponse.json({ error: "Too many reviews. Wait a minute and try again." }, { status: 429, headers: noStore });
  }
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Architecture is too large to review." }, { status: 413, headers: noStore });
  }
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) {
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
  const review = await critique(graph, env());
  return NextResponse.json(review, { headers: noStore });
}
