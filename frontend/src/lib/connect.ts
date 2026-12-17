/**
 * What may connect to what, why not, and which connection to make for you.
 * Rules are about meaning (traffic direction and component roles), so the
 * messages tell the user what to do instead.
 */
import { SPECS } from "@/engine/catalog";
import type { NodeKind, SimEdge, SimNode } from "@/engine/types";

/** Components that only receive traffic and never call anything. */
const TERMINAL: NodeKind[] = ["db_replica", "object_storage", "nosql", "search", "external"];

/** Likely downstream components, most likely first, used to auto-connect a new one. */
export const NATURAL_CHILDREN: Partial<Record<NodeKind, NodeKind[]>> = {
  client: ["geo", "cdn", "gateway", "lb", "realtime", "app"],
  geo: ["cdn", "gateway", "lb", "realtime", "app"],
  cdn: ["gateway", "lb", "app", "object_storage"],
  gateway: ["lb", "app", "realtime"],
  lb: ["app", "realtime"],
  app: ["cache", "db_primary", "db_replica", "nosql", "queue", "search", "object_storage", "external", "app"],
  realtime: ["cache", "queue", "app"],
  queue: ["worker"],
  worker: ["db_primary", "nosql", "search", "queue", "cache", "external", "object_storage"],
  cache: ["db_primary", "db_replica", "nosql"],
  db_primary: ["db_replica"],
};

const title = (k: NodeKind) => SPECS[k].title;

/** Why `source → target` is not allowed, or null if it is. */
export function connectionProblem(source: SimNode, target: SimNode, edges: SimEdge[]): string | null {
  if (source.id === target.id) return "A component can't call itself.";
  if (target.kind === "client") return "Client Traffic only sends requests. Connect it to the component users reach first.";
  if (TERMINAL.includes(source.kind)) return `${title(source.kind)} answers requests but doesn't call anything else.`;
  if (target.kind === "geo" && source.kind !== "client")
    return "The Global Traffic Manager is where users arrive: connect Client Traffic to it, and it to each region.";
  if (target.kind === "worker" && source.kind !== "queue")
    return "Workers pull messages from a queue. Connect a Kafka / Queue to the worker pool, and send work to the queue.";
  if (source.kind === "queue" && target.kind !== "worker" && target.kind !== "app")
    return "A queue is read by its consumers. Connect it to a Worker Pool (or a service that consumes it).";
  if (target.kind === "db_replica" && !["db_primary", "app", "cache", "worker", "lb"].includes(source.kind))
    return "Read replicas take reads from services and caches, and copies of writes from their primary.";
  if (edges.some((e) => e.source === source.id && e.target === target.id)) return "These two are already connected.";
  if (reaches(target.id, source.id, edges)) return "That would send requests in a loop. Requests have to flow one way.";
  return null;
}

function reaches(from: string, to: string, edges: SimEdge[]): boolean {
  const seen = new Set([from]);
  const stack = [from];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === to) return true;
    for (const e of edges)
      if (e.source === id && !seen.has(e.target)) {
        seen.add(e.target);
        stack.push(e.target);
      }
  }
  return false;
}

/**
 * Where to wire a newly added component of `kind`, given the selected one:
 * selected → new if the new kind naturally sits downstream, new → selected if
 * it naturally sits upstream, otherwise nothing.
 */
export function autoConnection(selected: SimNode | null, kind: NodeKind): "after" | "before" | null {
  if (!selected) return null;
  if (NATURAL_CHILDREN[selected.kind]?.includes(kind)) return "after";
  if (NATURAL_CHILDREN[kind]?.includes(selected.kind)) return "before";
  return null;
}
