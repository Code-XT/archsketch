/**
 * Tidy layout: a small layered ("Sugiyama-style") layout for request flow.
 * Columns follow the longest path from the traffic sources, rows are ordered
 * to keep connected components level with each other (barycentre sweeps).
 */
import { normalizeGraph } from "@/engine/simulate";
import type { SimGraph, XY } from "@/engine/types";

export const COL_GAP = 270;
export const ROW_GAP = 130;

export function tidyLayout(graph: SimGraph): Record<string, XY> {
  const { order, edges } = normalizeGraph(graph);
  const parents = new Map<string, string[]>(order.map((id) => [id, []]));
  const kids = new Map<string, string[]>(order.map((id) => [id, []]));
  for (const e of edges) {
    parents.get(e.target)!.push(e.source);
    kids.get(e.source)!.push(e.target);
  }

  // Column = longest path from a source (topological order makes this one pass).
  const col = new Map<string, number>();
  for (const id of order) col.set(id, Math.max(0, ...parents.get(id)!.map((p) => col.get(p)! + 1)));
  // Sources (traffic generators) sit just before their first consumer, keeping edges short.
  for (const id of [...order].reverse()) {
    const ks = kids.get(id)!;
    if (ks.length && !parents.get(id)!.length) col.set(id, Math.min(...ks.map((k) => col.get(k)!)) - 1);
  }

  const columns: string[][] = [];
  for (const id of order) (columns[col.get(id)!] ??= []).push(id);
  const rowOf = new Map<string, number>();
  const place = () => columns.forEach((c) => c?.forEach((id, i) => rowOf.set(id, i)));
  place();
  const bary = (id: string, side: Map<string, string[]>) => {
    const ns = side.get(id)!;
    return ns.length ? ns.reduce((a, n) => a + rowOf.get(n)!, 0) / ns.length : rowOf.get(id)!;
  };
  for (let sweep = 0; sweep < 4; sweep++) {
    const side = sweep % 2 === 0 ? parents : kids;
    const cols = sweep % 2 === 0 ? columns : [...columns].reverse();
    for (const c of cols) {
      if (!c) continue;
      c.sort((a, b) => bary(a, side) - bary(b, side));
      c.forEach((id, i) => rowOf.set(id, i));
    }
  }

  // Centre each column on the tallest one.
  const tallest = Math.max(1, ...columns.map((c) => c?.length ?? 0));
  const pos: Record<string, XY> = {};
  columns.forEach((c, ci) => {
    if (!c) return;
    const offset = ((tallest - c.length) * ROW_GAP) / 2;
    c.forEach((id, i) => (pos[id] = { x: ci * COL_GAP, y: offset + i * ROW_GAP }));
  });
  return pos;
}
