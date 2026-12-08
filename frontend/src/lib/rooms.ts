/** Optional persistent rooms, backed by the Go API when NEXT_PUBLIC_ROOMS_API_URL is set. */
import { sanitizeGraph } from "@/engine/schema";
import type { SimGraph } from "@/engine/types";

export const ROOMS_API = (process.env.NEXT_PUBLIC_ROOMS_API_URL ?? "").replace(/\/+$/, "");
export const roomsEnabled = ROOMS_API.length > 0;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{6,32}$/;

export async function saveRoom(graph: SimGraph): Promise<string> {
  const res = await fetch(`${ROOMS_API}/api/rooms`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ graph }),
  });
  if (!res.ok) throw new Error(`Saving failed (${res.status}).`);
  const j = (await res.json()) as { id?: unknown };
  if (typeof j.id !== "string" || !ROOM_ID_RE.test(j.id)) throw new Error("The server returned an invalid room id.");
  return j.id;
}

export async function loadRoom(id: string): Promise<SimGraph | null> {
  if (!ROOM_ID_RE.test(id)) return null;
  const res = await fetch(`${ROOMS_API}/api/rooms/${encodeURIComponent(id)}`);
  if (!res.ok) return null;
  const j = (await res.json()) as { graph?: unknown };
  return sanitizeGraph(j.graph);
}
