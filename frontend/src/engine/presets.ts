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
const at = (col: number, row: number): XY => ({ x: Math.round(col * X), y: Math.round(row * 120) });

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
  {
    id: "checkout",
    name: "Checkout with Service Fan-out",
    tagline: "Parallel calls, NoSQL, payment API",
    description:
      "Each checkout calls inventory, orders, fraud scoring and the payment provider at once, so it is as fast as the slowest call. Inventory lives in a sharded NoSQL store with a few hot products. Run a flash sale: the payment provider's quota and the hot inventory shard give out long before your own servers do.",
    graph: () => ({
      nodes: [
        makeNode("client", "shoppers", { label: "Shoppers", config: { rps: 3000, readRatio: 0.5, payloadKb: 3 }, position: at(0, 1.95) }),
        makeNode("gateway", "gw", { label: "API Gateway", config: { rateLimit: true, limitRps: 30000 }, position: at(1, 1.95) }),
        makeNode("lb", "lb", { label: "Load Balancer", config: { algorithm: "least_conn" }, position: at(2, 1.95) }),
        makeNode("app", "checkout", { label: "Checkout API", config: { instances: 6, tier: "large", calls: "parallel" }, position: at(3, 1.95) }),
        makeNode("app", "inventory", { label: "Inventory Service", config: { instances: 6, tier: "medium" }, position: at(4.3, 0) }),
        makeNode("app", "orders", { label: "Orders Service", config: { instances: 6, tier: "medium" }, position: at(4.3, 1.3) }),
        makeNode("external", "fraud", {
          label: "Fraud Scoring API",
          config: { latencyMs: 60, errorRate: 0.002, quotaRps: 20000, retries: 1, pricePerMillion: 2 },
          position: at(4.3, 2.6),
        }),
        makeNode("external", "payments", {
          label: "Payment Provider",
          config: { latencyMs: 180, errorRate: 0.01, quotaRps: 6000, retries: 2, pricePerMillion: 0 },
          position: at(4.3, 3.9),
        }),
        makeNode("cache", "stock-cache", { label: "Stock Cache", config: { hitRate: 0.8, ttlSec: 30, tier: "medium", replicas: 1 }, position: at(5.6, -0.6) }),
        makeNode("nosql", "inventory-db", { label: "Inventory Store", config: { shards: 4, replication: 3, tier: "small", hotKeySkew: 0.5 }, position: at(6.8, 0.3) }),
        makeNode("nosql", "orders-db", { label: "Orders Store", config: { shards: 8, replication: 3, tier: "medium", hotKeySkew: 0.02 }, position: at(5.6, 1.3) }),
      ],
      edges: [
        edge("shoppers", "gw"),
        edge("gw", "lb"),
        edge("lb", "checkout"),
        edge("checkout", "inventory"),
        edge("checkout", "orders"),
        edge("checkout", "fraud"),
        edge("checkout", "payments"),
        edge("inventory", "stock-cache"),
        edge("stock-cache", "inventory-db"),
        edge("inventory", "inventory-db"),
        edge("orders", "orders-db"),
      ],
    }),
  },
  {
    id: "chat",
    name: "Global Chat",
    tagline: "Two regions, WebSockets, search, autoscaling",
    description:
      "Messages arrive over WebSockets in two regions, are shared between gateway instances over Redis pub/sub, and are stored and indexed by autoscaled workers. A second endpoint serves history and search. Take a region offline to see whether the other can hold everyone, or run a flash sale and watch the pools scale out.",
    graph: () => ({
      nodes: [
        makeNode("client", "chatters", { label: "Chat messages", config: { rps: 20000, readRatio: 0, payloadKb: 1 }, position: at(0, 1) }),
        makeNode("client", "readers", { label: "History & search", config: { rps: 6000, readRatio: 0.95, payloadKb: 8 }, position: at(0, 4.6) }),
        makeNode("geo", "geo", { label: "Global Traffic Manager", config: { mode: "active_active", crossRegionMs: 80 }, position: at(1, 1) }),
        makeNode("realtime", "ws-eu", { label: "WebSockets EU", config: { instances: 13, tier: "large", msgIntervalSec: 60, fanout: 30 }, position: at(2, 0.2) }),
        makeNode("realtime", "ws-us", { label: "WebSockets US", config: { instances: 13, tier: "large", msgIntervalSec: 60, fanout: 30 }, position: at(2, 1.8) }),
        makeNode("cache", "pubsub", { label: "Redis pub/sub", config: { hitRate: 0, ttlSec: 60, tier: "medium", replicas: 1 }, position: at(3.2, -0.6) }),
        makeNode("app", "chat", {
          label: "Chat Service",
          config: { instances: 4, tier: "large", autoscale: true, maxInstances: 30, timeoutMs: 1000, circuitBreaker: true },
          position: at(3.2, 1),
        }),
        makeNode("external", "push", {
          label: "Mobile Push API",
          config: { latencyMs: 150, errorRate: 0.005, quotaRps: 50000, retries: 1, pricePerMillion: 0 },
          position: at(4.4, 2.2),
        }),
        makeNode("queue", "kafka", { label: "Kafka: messages", config: { brokers: 3, deadLetter: false, retentionHours: 72 }, position: at(4.4, 0.6) }),
        makeNode("worker", "indexers", {
          label: "Store & index workers",
          config: { instances: 20, tier: "large", failureRate: 0.001, autoscale: true, maxInstances: 80 },
          position: at(5.6, 0.6),
        }),
        makeNode("queue", "dlq", { label: "Dead-Letter Queue", config: { brokers: 3, deadLetter: true, retentionHours: 336 }, position: at(6.8, -0.4) }),
        makeNode("nosql", "messages", { label: "Messages Store", config: { shards: 16, replication: 3, tier: "medium", hotKeySkew: 0.05 }, position: at(6.8, 1.9) }),
        makeNode("search", "search", { label: "Message Search", config: { nodes: 6, tier: "large", shards: 6, replicas: 1, share: 0.3 }, position: at(6.8, 3.6) }),
        makeNode("gateway", "gw", { label: "API Gateway", config: { rateLimit: true, limitRps: 20000 }, position: at(1, 4.6) }),
        makeNode("app", "history", {
          label: "History API",
          config: { instances: 3, tier: "large", autoscale: true, maxInstances: 20 },
          position: at(2.6, 4.6),
        }),
        makeNode("cache", "msg-cache", { label: "Message Cache", config: { hitRate: 0.8, ttlSec: 300, tier: "medium", replicas: 1 }, position: at(4.4, 3.6) }),
      ],
      edges: [
        edge("chatters", "geo"),
        edge("geo", "ws-eu"),
        edge("geo", "ws-us"),
        edge("ws-eu", "pubsub"),
        edge("ws-us", "pubsub"),
        edge("ws-eu", "chat"),
        edge("ws-us", "chat"),
        edge("chat", "kafka"),
        edge("chat", "push"),
        edge("kafka", "indexers"),
        edge("indexers", "messages"),
        edge("indexers", "search"),
        edge("indexers", "dlq"),
        edge("readers", "gw"),
        edge("gw", "history"),
        edge("history", "msg-cache"),
        edge("msg-cache", "messages"),
        edge("history", "search"),
      ],
    }),
  },
];

export function presetById(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}
