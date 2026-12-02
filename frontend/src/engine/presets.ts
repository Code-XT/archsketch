/** Pre-loaded reference architectures. */
import { SPECS } from "./catalog";
import type { NodeConfigMap, NodeKind, SimEdge, SimGraph, SimNode, XY } from "./types";

export function makeNode<K extends NodeKind>(
  kind: K,
  id: string,
  opts: { label?: string; config?: Partial<NodeConfigMap[K]>; position?: XY } = {},
): SimNode {
  return {
    id,
    kind,
    label: opts.label ?? SPECS[kind].title,
    config: { ...SPECS[kind].defaults, ...(opts.config ?? {}) },
    position: opts.position,
  } as SimNode;
}

export const edge = (source: string, target: string): SimEdge => ({ id: `e-${source}-${target}`, source, target });

const X = 230; // column spacing
const at = (col: number, row: number): XY => ({ x: col * X, y: row * 120 });

export interface Preset {
  id: string;
  name: string;
  tagline: string;
  description: string;
  graph: () => SimGraph;
}

export const PRESETS: Preset[] = [
  {
    id: "monolith",
    name: "Naive Monolith",
    tagline: "Breaks at ~5k RPS",
    description:
      "One app server and one Postgres. At 5k RPS the database is ~95% busy and p99 explodes; push the slider past 5.5k and it starts dropping requests. Try adding a Redis cache or read replica.",
    graph: () => ({
      nodes: [
        makeNode("client", "clients", { label: "Web Clients", config: { rps: 5000, readRatio: 0.8, payloadKb: 8 }, position: at(0, 1) }),
        makeNode("app", "app", { label: "Monolith", config: { instances: 1, tier: "large" }, position: at(1.3, 1) }),
        makeNode("db_primary", "db", { label: "Postgres", config: { tier: "small", standby: false, storageGb: 200 }, position: at(2.6, 1) }),
      ],
      edges: [edge("clients", "app"), edge("app", "db")],
    }),
  },
  {
    id: "url-shortener",
    name: "URL Shortener / Read-Heavy Feed",
    tagline: "100k RPS, read-heavy",
    description:
      "CDN absorbs most redirects, a least-connections LB fans out to an app cluster, Redis serves hot keys and two replicas take the misses. Kill the cache to watch the thundering herd hit the replicas.",
    graph: () => ({
      nodes: [
        makeNode("client", "clients", { label: "Global Users", config: { rps: 100000, readRatio: 0.95, payloadKb: 1 }, position: at(0, 2) }),
        makeNode("cdn", "cdn", { label: "CDN", config: { hitRate: 0.6 }, position: at(1, 2) }),
        makeNode("lb", "lb", { label: "Load Balancer", config: { algorithm: "least_conn" }, position: at(2, 2) }),
        makeNode("app", "app", { label: "Shortener API", config: { instances: 10, tier: "large" }, position: at(3, 2) }),
        makeNode("cache", "redis", { label: "Redis", config: { hitRate: 0.92, ttlSec: 300, tier: "medium", replicas: 1 }, position: at(4.2, 0.4) }),
        makeNode("db_replica", "replica1", { label: "Replica A", config: { tier: "large" }, position: at(4.2, 1.6) }),
        makeNode("db_replica", "replica2", { label: "Replica B", config: { tier: "large" }, position: at(4.2, 2.8) }),
        makeNode("db_primary", "primary", { label: "Postgres Primary", config: { tier: "large", standby: true, storageGb: 500 }, position: at(5.4, 3.6) }),
      ],
      edges: [
        edge("clients", "cdn"),
        edge("cdn", "lb"),
        edge("lb", "app"),
        edge("app", "redis"),
        edge("app", "replica1"),
        edge("app", "replica2"),
        edge("app", "primary"),
        edge("primary", "replica1"),
        edge("primary", "replica2"),
      ],
    }),
  },
  {
    id: "payments",
    name: "Event-Driven Payments & Webhooks",
    tagline: "Kafka + idempotent workers + DLQ",
    description:
      "The API acks payments after a durable Kafka write; idempotent workers settle them into Postgres and park poison messages in a dead-letter queue. Spike traffic 5x: the API stays fast while the queue lag grows and drains.",
    graph: () => ({
      nodes: [
        makeNode("client", "clients", { label: "Merchants", config: { rps: 3000, readRatio: 0.1, payloadKb: 2 }, position: at(0, 1.5) }),
        makeNode("gateway", "gw", { label: "API Gateway", config: { rateLimit: true, limitRps: 20000 }, position: at(1, 1.5) }),
        makeNode("lb", "lb", { label: "Load Balancer", config: { algorithm: "least_conn" }, position: at(2, 1.5) }),
        makeNode("app", "api", { label: "Payments API", config: { instances: 4, tier: "large" }, position: at(3, 1.5) }),
        makeNode("queue", "kafka", { label: "Kafka: payments", config: { brokers: 3, deadLetter: false, retentionHours: 168 }, position: at(4.2, 0.6) }),
        makeNode("worker", "workers", { label: "Idempotent Workers", config: { instances: 6, tier: "large", failureRate: 0.01 }, position: at(5.4, 0.6) }),
        makeNode("queue", "dlq", { label: "Dead-Letter Queue", config: { brokers: 3, deadLetter: true, retentionHours: 336 }, position: at(6.6, -0.4) }),
        makeNode("db_primary", "ledger", { label: "Ledger DB", config: { tier: "large", standby: true, storageGb: 1000 }, position: at(6.6, 1.5) }),
        makeNode("db_replica", "ledger-ro", { label: "Ledger Replica", config: { tier: "medium" }, position: at(4.2, 2.6) }),
      ],
      edges: [
        edge("clients", "gw"),
        edge("gw", "lb"),
        edge("lb", "api"),
        edge("api", "kafka"),
        edge("api", "ledger-ro"),
        edge("kafka", "workers"),
        edge("workers", "ledger"),
        edge("workers", "dlq"),
        edge("ledger", "ledger-ro"),
      ],
    }),
  },
];

export function presetById(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}
