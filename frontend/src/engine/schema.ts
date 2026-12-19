/**
 * Validation of untrusted graph documents (share links, saved rooms, API bodies).
 * Unknown kinds/keys are dropped, configs clamped, sizes bounded.
 */
import { isNodeKind, sanitizeConfig } from "./catalog";
import { sanitizeChaos, sanitizeEdgeFaults, sanitizeNodeFaults, sanitizeSlo } from "./faults";
import type { SimEdge, SimGraph, SimNode } from "./types";

export const LIMITS = { nodes: 120, edges: 400, label: 40 } as const;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const EDGE_ID_RE = /^[A-Za-z0-9_-]{1,140}$/;

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(-1e6, Math.min(1e6, v)) : undefined);

export function sanitizeGraph(raw: unknown): SimGraph | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { nodes?: unknown; edges?: unknown; chaos?: unknown; slo?: unknown };
  if (!Array.isArray(r.nodes) || !Array.isArray(r.edges)) return null;
  if (r.nodes.length > LIMITS.nodes || r.edges.length > LIMITS.edges) return null;

  const nodes: SimNode[] = [];
  const ids = new Set<string>();
  for (const item of r.nodes) {
    if (!item || typeof item !== "object") return null;
    const n = item as Record<string, unknown>;
    if (typeof n.id !== "string" || !ID_RE.test(n.id) || ids.has(n.id) || !isNodeKind(n.kind)) return null;
    ids.add(n.id);
    const label =
      typeof n.label === "string" && n.label.trim()
        ? n.label.replace(/[\u0000-\u001f]/g, "").slice(0, LIMITS.label)
        : n.kind;
    const pos = n.position as Record<string, unknown> | undefined;
    const x = num(pos?.x);
    const y = num(pos?.y);
    nodes.push({
      id: n.id,
      kind: n.kind,
      label,
      config: sanitizeConfig(n.kind, n.config),
      down: n.down === true || undefined,
      spike: (n.kind === "client" && n.spike === true) || undefined,
      faults: sanitizeNodeFaults(n.kind, n.faults),
      position: x !== undefined && y !== undefined ? { x, y } : undefined,
    } as SimNode);
  }

  const edges: SimEdge[] = [];
  const seen = new Set<string>();
  for (const item of r.edges) {
    if (!item || typeof item !== "object") return null;
    const e = item as Record<string, unknown>;
    if (typeof e.source !== "string" || typeof e.target !== "string") return null;
    if (!ids.has(e.source) || !ids.has(e.target) || e.source === e.target) continue;
    const key = `${e.source}->${e.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const faults = sanitizeEdgeFaults(e.faults);
    edges.push({
      id: typeof e.id === "string" && EDGE_ID_RE.test(e.id) ? e.id : `e-${e.source}-${e.target}`,
      source: e.source,
      target: e.target,
      ...(faults ? { faults } : {}),
    });
  }
  const chaos = sanitizeChaos(r.chaos);
  const slo = sanitizeSlo(r.slo);
  return { nodes, edges, ...(chaos ? { chaos } : {}), ...(slo ? { slo } : {}) };
}
