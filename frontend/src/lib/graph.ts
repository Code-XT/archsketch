import type { Edge, Node } from "@xyflow/react";
import type { NodeConfigMap, NodeKind, SimGraph, SimNode } from "@/engine/types";

export type ArchData = {
  kind: NodeKind;
  label: string;
  config: NodeConfigMap[NodeKind];
  down?: boolean;
  spike?: boolean;
};
export type ArchNode = Node<ArchData, "arch">;
export type FlowEdge = Edge<Record<string, never>, "flow">;

export function toSimGraph(nodes: ArchNode[], edges: FlowEdge[]): SimGraph {
  return {
    nodes: nodes.map(
      (n) =>
        ({
          id: n.id,
          kind: n.data.kind,
          label: n.data.label,
          config: n.data.config,
          down: n.data.down || undefined,
          spike: n.data.spike || undefined,
          position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
        }) as SimNode,
    ),
    edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
  };
}

export function fromSimGraph(g: SimGraph): { nodes: ArchNode[]; edges: FlowEdge[] } {
  return {
    nodes: g.nodes.map((n, i) => ({
      id: n.id,
      type: "arch",
      position: n.position ?? { x: 240 * (i % 5), y: 140 * Math.floor(i / 5) },
      data: { kind: n.kind, label: n.label, config: n.config, down: n.down, spike: n.spike },
    })),
    edges: g.edges.map((e) => ({ id: e.id, source: e.source, target: e.target, type: "flow" })),
  };
}

/** Graph identity minus positions: the simulation only re-runs when this changes. */
export function structuralKey(g: SimGraph): string {
  return JSON.stringify([
    g.nodes.map((n) => [n.id, n.kind, n.label, n.config, n.down ?? false, n.spike ?? false]),
    g.edges.map((e) => [e.id, e.source, e.target]),
  ]);
}

export function newId(kind: NodeKind): string {
  const rnd =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().slice(0, 6)
      : Math.random().toString(36).slice(2, 8);
  return `${kind.replace("_", "-")}-${rnd}`;
}
