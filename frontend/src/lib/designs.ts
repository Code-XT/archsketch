/**
 * "My designs": user-created architectures persisted in the browser's localStorage.
 * Everything read back is re-validated, so a corrupted or hand-edited entry is
 * dropped instead of breaking the app.
 */
import { sanitizeGraph } from "@/engine/schema";
import type { SimGraph } from "@/engine/types";

export const DESIGNS_KEY = "archsketch.designs.v1";
export const CURRENT_KEY = "archsketch.current.v1";
export const MAX_DESIGNS = 100;
export const MAX_NAME = 60;

export interface SavedDesign {
  id: string;
  name: string;
  graph: SimGraph;
  createdAt: number;
  updatedAt: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const ID_RE = /^d-[A-Za-z0-9]{6,24}$/;

export function cleanName(raw: unknown, fallback = "Untitled design"): string {
  if (typeof raw !== "string") return fallback;
  const s = raw.replace(/[\u0000-\u001f]/g, "").trim().slice(0, MAX_NAME);
  return s || fallback;
}

export function newDesignId(): string {
  const rnd =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14).padEnd(8, "0");
  return `d-${rnd}`;
}

/** Most recently edited first. Invalid entries are skipped. */
export function readDesigns(storage: StorageLike): SavedDesign[] {
  let raw: unknown;
  try {
    raw = JSON.parse(storage.getItem(DESIGNS_KEY) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: SavedDesign[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_DESIGNS)) {
    if (!item || typeof item !== "object") continue;
    const d = item as Record<string, unknown>;
    if (typeof d.id !== "string" || !ID_RE.test(d.id) || seen.has(d.id)) continue;
    const graph = sanitizeGraph(d.graph);
    if (!graph) continue;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    seen.add(d.id);
    out.push({ id: d.id, name: cleanName(d.name), graph, createdAt: num(d.createdAt), updatedAt: num(d.updatedAt) });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Returns false when the browser refuses (quota exceeded, storage disabled). */
export function writeDesigns(storage: StorageLike, designs: SavedDesign[]): boolean {
  try {
    storage.setItem(DESIGNS_KEY, JSON.stringify(designs.slice(0, MAX_DESIGNS)));
    return true;
  } catch {
    return false;
  }
}

/** "Untitled design 1", "Untitled design 2", … using the lowest free number. */
export function untitledName(designs: SavedDesign[]): string {
  const taken = new Set(designs.map((d) => d.name));
  for (let i = 1; ; i++) if (!taken.has(`Untitled design ${i}`)) return `Untitled design ${i}`;
}

/** `base`, or `base (2)`, `base (3)`, … if the name is already used. */
export function uniqueName(designs: SavedDesign[], base: string): string {
  const name = cleanName(base);
  const taken = new Set(designs.map((d) => d.name));
  if (!taken.has(name)) return name;
  for (let i = 2; ; i++) {
    const candidate = `${name.slice(0, MAX_NAME - 5)} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function createDesign(designs: SavedDesign[], name: string, graph: SimGraph, now = Date.now()): SavedDesign {
  return { id: newDesignId(), name: uniqueName(designs, name), graph, createdAt: now, updatedAt: now };
}

/** Replaces (or adds) a design and keeps the list ordered by last edit. */
export function upsertDesign(designs: SavedDesign[], design: SavedDesign): SavedDesign[] {
  return [design, ...designs.filter((d) => d.id !== design.id)].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function removeDesign(designs: SavedDesign[], id: string): SavedDesign[] {
  return designs.filter((d) => d.id !== id);
}
