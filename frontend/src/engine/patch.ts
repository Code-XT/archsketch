/**
 * Declarative graph mutations used by "Auto-Fix". The same validator guards
 * fixes produced by the deterministic auditor and by an LLM, so untrusted
 * output can only ever add known component kinds, touch existing ids and set
 * in-range config values.
 */
import { isConfigKey, isNodeKind, sanitizeConfig, SPECS } from "./catalog";
import type { NodeKind, SimGraph, SimNode, XY } from "./types";

export type PatchOp =
  | { op: "update"; id: string; label?: string; config?: Record<string, unknown>; down?: boolean }
  | { op: "add"; node: { id: string; kind: NodeKind; label?: string; config?: Record<string, unknown> } }
  | { op: "connect"; source: string; target: string }
  | { op: "disconnect"; source: string; target: string };

export interface GraphFix {
  label: string;
  ops: PatchOp[];
}

export const MAX_OPS = 24;
export const MAX_NODES = 120;
const ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const cleanLabel = (v: unknown, fallback: string) =>
  typeof v === "string" && v.trim() ? v.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 40) : fallback;

/**
 * Validates and normalises an untrusted list of ops against a graph.
 * Returns null if anything is malformed (all-or-nothing), else sanitised ops.
 */
export function validateOps(graph: SimGraph, raw: unknown): PatchOp[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OPS) return null;
  const kinds = new Map<string, NodeKind>(graph.nodes.map((n) => [n.id, n.kind]));
  const out: PatchOp[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const o = item as Record<string, unknown>;
    switch (o.op) {
      case "update": {
        if (typeof o.id !== "string" || !kinds.has(o.id)) return null;
        const op: PatchOp = { op: "update", id: o.id };
        if (o.label !== undefined) op.label = cleanLabel(o.label, o.id);
        if (o.config !== undefined) {
          const config = pickConfig(kinds.get(o.id)!, o.config);
          if (!config) return null;
          op.config = config;
        }
        if (o.down !== undefined) {
          if (typeof o.down !== "boolean") return null;
          op.down = o.down;
        }
        out.push(op);
        break;
      }
      case "add": {
        const n = o.node as Record<string, unknown> | undefined;
        if (!n || typeof n !== "object") return null;
        if (typeof n.id !== "string" || !ID_RE.test(n.id) || kinds.has(n.id)) return null;
        if (!isNodeKind(n.kind)) return null;
        if (kinds.size >= MAX_NODES) return null;
        kinds.set(n.id, n.kind);
        let config: Record<string, unknown> | undefined;
        if (n.config !== undefined) {
          const picked = pickConfig(n.kind, n.config);
          if (!picked) return null;
          config = picked;
        }
        out.push({ op: "add", node: { id: n.id, kind: n.kind, label: cleanLabel(n.label, SPECS[n.kind].title), config } });
        break;
      }
      case "connect":
      case "disconnect": {
        if (typeof o.source !== "string" || typeof o.target !== "string") return null;
        if (!kinds.has(o.source) || !kinds.has(o.target) || o.source === o.target) return null;
        if (o.op === "connect" && kinds.get(o.target) === "client") return null;
        out.push({ op: o.op, source: o.source, target: o.target });
        break;
      }
      default:
        return null;
    }
  }
  return out;
}

/** Keeps only known config fields of `kind`; null if the value is not a plain object. */
function pickConfig(kind: NodeKind, raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (isConfigKey(kind, k)) out[k] = v;
  return out;
}

const edgeId = (s: string, t: string) => `e-${s}-${t}`;

/** Applies ops (assumed validated) and returns a new graph. New nodes are placed next to their neighbours. */
export function applyPatch(graph: SimGraph, ops: PatchOp[]): SimGraph {
  const nodes: SimNode[] = graph.nodes.map((n) => ({ ...n, config: { ...n.config } }) as SimNode);
  let edges = graph.edges.map((e) => ({ ...e }));
  const byId = () => new Map(nodes.map((n) => [n.id, n]));
  const added: string[] = [];

  for (const op of ops) {
    const map = byId();
    switch (op.op) {
      case "update": {
        const n = map.get(op.id);
        if (!n) break;
        if (op.label) n.label = op.label;
        if (op.config) n.config = sanitizeConfig(n.kind, op.config, n.config as never) as never;
        if (op.down !== undefined) n.down = op.down || undefined;
        break;
      }
      case "add": {
        if (map.has(op.node.id)) break;
        const kind = op.node.kind;
        nodes.push({
          id: op.node.id,
          kind,
          label: op.node.label ?? SPECS[kind].title,
          config: sanitizeConfig(kind, op.node.config),
        } as SimNode);
        added.push(op.node.id);
        break;
      }
      case "connect":
        if (map.has(op.source) && map.has(op.target) && !edges.some((e) => e.source === op.source && e.target === op.target))
          edges.push({ id: edgeId(op.source, op.target), source: op.source, target: op.target });
        break;
      case "disconnect":
        edges = edges.filter((e) => !(e.source === op.source && e.target === op.target));
        break;
    }
  }

  placeNewNodes(nodes, edges, added);
  return { nodes, edges };
}

const COL = 230;
const ROW = 120;

function placeNewNodes(nodes: SimNode[], edges: SimGraph["edges"], added: string[]) {
  const map = new Map(nodes.map((n) => [n.id, n]));
  for (const id of added) {
    const n = map.get(id)!;
    const parents = edges.filter((e) => e.target === id).map((e) => map.get(e.source)!.position).filter(Boolean) as XY[];
    const kids = edges.filter((e) => e.source === id).map((e) => map.get(e.target)!.position).filter(Boolean) as XY[];
    let pos: XY;
    if (parents.length && kids.length) {
      const px = Math.max(...parents.map((p) => p.x));
      const kx = Math.min(...kids.map((p) => p.x));
      const ys = [...parents, ...kids].map((p) => p.y);
      pos = { x: kx - px > COL * 1.2 ? (px + kx) / 2 : px + COL / 2, y: ys.reduce((a, b) => a + b, 0) / ys.length + ROW };
    } else if (parents.length) {
      pos = { x: Math.max(...parents.map((p) => p.x)) + COL, y: parents.reduce((a, p) => a + p.y, 0) / parents.length + ROW };
    } else if (kids.length) {
      pos = { x: Math.min(...kids.map((p) => p.x)) - COL, y: kids.reduce((a, p) => a + p.y, 0) / kids.length - ROW };
    } else {
      const maxX = Math.max(0, ...nodes.filter((m) => m.position).map((m) => m.position!.x));
      pos = { x: maxX + COL, y: 0 };
    }
    // Nudge down until it does not overlap an existing plate.
    for (let i = 0; i < 20; i++) {
      const clash = nodes.some(
        (m) => m.id !== id && m.position && Math.abs(m.position.x - pos.x) < 190 && Math.abs(m.position.y - pos.y) < 95,
      );
      if (!clash) break;
      pos = { x: pos.x, y: pos.y + ROW };
    }
    n.position = { x: Math.round(pos.x), y: Math.round(pos.y) };
  }
}

/** Unique id for a node added by a fix. */
export function freshId(graph: SimGraph, base: string): string {
  const ids = new Set(graph.nodes.map((n) => n.id));
  if (!ids.has(base)) return base;
  for (let i = 2; ; i++) if (!ids.has(`${base}-${i}`)) return `${base}-${i}`;
}
