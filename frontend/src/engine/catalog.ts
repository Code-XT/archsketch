/**
 * Component catalog: defaults, capacity model and pricing for every node kind.
 *
 * Capacity is modelled as an M/M/c station: `servers` parallel workers (threads,
 * connections, partitions) each with an exponential service time per request
 * class. Numbers are deliberately round, order-of-magnitude figures loosely based
 * on public cloud instance benchmarks; they are documented in the README.
 */
import type { FlowClass, NodeConfigMap, NodeKind, SimNode, Tier } from "./types";

export const TIER_MULT: Record<Tier, number> = { small: 1, medium: 2, large: 4, xlarge: 8 };

export const TIER_LABEL: Record<Tier, string> = {
  small: "Small · 2 vCPU / 4 GB",
  medium: "Medium · 4 vCPU / 16 GB",
  large: "Large · 8 vCPU / 32 GB",
  xlarge: "XLarge · 16 vCPU / 64 GB",
};

export interface KindSpec<K extends NodeKind = NodeKind> {
  kind: K;
  title: string;
  short: string;
  group: "Edge & Routing" | "Compute & Async" | "Storage & Caching" | "External";
  description: string;
  defaults: NodeConfigMap[K];
  /** Fixed network / protocol overhead added to every request (ms). */
  baseMs: number;
  /** Mean service time per request class in ms (null = class not served). */
  serviceMs: Partial<Record<FlowClass, number>>;
  /** Managed services scale out transparently: infinite capacity, no queueing. */
  managed: boolean;
}

/** Servers (parallel service slots) for a node given its config. */
export function serversFor(node: SimNode): number {
  switch (node.kind) {
    case "app":
      return 8 * TIER_MULT[node.config.tier] * Math.max(0, node.config.instances);
    case "worker":
      return 4 * TIER_MULT[node.config.tier] * Math.max(0, node.config.instances);
    case "realtime":
      return 4 * TIER_MULT[node.config.tier] * Math.max(0, node.config.instances);
    case "search":
      return 8 * TIER_MULT[node.config.tier] * Math.max(0, node.config.nodes);
    case "db_primary":
    case "db_replica":
      return 40 * TIER_MULT[node.config.tier];
    case "cache":
      // Redis is effectively single-threaded per shard; replicas add read slots.
      return 2 * (1 + Math.max(0, node.config.replicas));
    case "queue":
      return 4 * Math.max(0, node.config.brokers);
    case "nosql":
      // Capacity is set by the hottest shard: every copy of it serves reads.
      // Whole slots only: the M/M/c maths needs an integer server count.
      return Math.max(1, Math.floor((8 * TIER_MULT[node.config.tier] * Math.max(1, node.config.replication)) / hotShardShare(node.config)));
    default:
      return Infinity;
  }
}

/** Per-request service time (ms) for a class on a given node. Cache speed scales with tier. */
export function serviceMsFor(node: SimNode, cls: FlowClass): number {
  const spec = SPECS[node.kind];
  const base = spec.serviceMs[cls] ?? spec.serviceMs.read ?? 0;
  if (node.kind === "cache") return base / TIER_MULT[node.config.tier];
  // A write is applied on every copy of its shard.
  if (node.kind === "nosql" && cls !== "read") return base * Math.max(1, node.config.replication);
  // Every inbound message is pushed to `fanout` open sockets.
  if (node.kind === "realtime") return base + 0.02 * Math.max(1, node.config.fanout);
  if (node.kind === "search") {
    // A query is scattered to every shard and gathered; a document is indexed on every copy.
    if (cls === "read") return 1 + 0.6 * Math.max(1, node.config.shards);
    return 2 * (1 + Math.max(0, node.config.replicas));
  }
  return base;
}

/** Open WebSockets one gateway instance can hold (memory-bound). */
export function connectionsPerInstance(tier: Tier): number {
  return 25000 * TIER_MULT[tier];
}

/** Target utilisation autoscalers aim for. */
export const AUTOSCALE_TARGET = 0.6;

/** Share of a NoSQL store's traffic that lands on its busiest shard. */
export function hotShardShare(c: { shards: number; hotKeySkew: number }): number {
  const even = 1 / Math.max(1, c.shards);
  return Math.min(1, even + Math.max(0, c.hotKeySkew) * (1 - even));
}

export const SPECS: { [K in NodeKind]: KindSpec<K> } = {
  client: {
    kind: "client",
    title: "Client Traffic",
    short: "Clients",
    group: "Edge & Routing",
    description: "Traffic generator: peak RPS and read/write mix.",
    defaults: { rps: 2000, readRatio: 0.8, payloadKb: 4 },
    baseMs: 0,
    serviceMs: {},
    managed: true,
  },
  cdn: {
    kind: "cdn",
    title: "CDN",
    short: "CDN",
    group: "Edge & Routing",
    description: "Edge cache. Serves cacheable reads at the edge; misses and writes go to origin.",
    defaults: { hitRate: 0.6 },
    baseMs: 12,
    serviceMs: { read: 1, write: 1 },
    managed: true,
  },
  gateway: {
    kind: "gateway",
    title: "API Gateway",
    short: "Gateway",
    group: "Edge & Routing",
    description: "Auth, routing and optional token-bucket rate limiting (HTTP 429 above the limit).",
    defaults: { rateLimit: true, limitRps: 10000 },
    baseMs: 4,
    serviceMs: { read: 1, write: 1 },
    managed: true,
  },
  lb: {
    kind: "lb",
    title: "Load Balancer",
    short: "LB",
    group: "Edge & Routing",
    description: "L7 load balancer. Round-robin splits evenly; least-connections weights by capacity.",
    defaults: { algorithm: "least_conn" },
    baseMs: 1,
    serviceMs: { read: 0.2, write: 0.2 },
    managed: true,
  },
  app: {
    kind: "app",
    title: "App Server",
    short: "App",
    group: "Compute & Async",
    description:
      "Stateless service tier. Reads go cache → replicas → primary; writes go to a queue if present, else the primary. Calls to other services can split traffic, or call every service in sequence or in parallel.",
    defaults: {
      instances: 2,
      tier: "medium",
      calls: "split",
      autoscale: false,
      maxInstances: 20,
      timeoutMs: 0,
      circuitBreaker: false,
    },
    baseMs: 1,
    serviceMs: { read: 4, write: 6 },
    managed: false,
  },
  queue: {
    kind: "queue",
    title: "Kafka / Queue",
    short: "Queue",
    group: "Compute & Async",
    description: "Durable log. Absorbs bursts: producers get a fast ack while consumers drain at their own pace.",
    defaults: { brokers: 3, deadLetter: false, retentionHours: 72 },
    baseMs: 2,
    serviceMs: { write: 0.12, async: 0.12, read: 0.12 },
    managed: false,
  },
  worker: {
    kind: "worker",
    title: "Worker Pool",
    short: "Workers",
    group: "Compute & Async",
    description: "Queue consumers. Pull messages at their own capacity; failures go to a dead-letter queue.",
    defaults: { instances: 2, tier: "medium", failureRate: 0.01, autoscale: false, maxInstances: 20 },
    baseMs: 1,
    serviceMs: { async: 25, write: 25, read: 25 },
    managed: false,
  },
  cache: {
    kind: "cache",
    title: "Redis Cache",
    short: "Redis",
    group: "Storage & Caching",
    description: "Cache-aside lookups. Effective hit rate drops with short TTLs; writes invalidate keys.",
    defaults: { hitRate: 0.85, ttlSec: 300, tier: "medium", replicas: 1 },
    baseMs: 0.5,
    serviceMs: { read: 0.04, write: 0.04 },
    managed: false,
  },
  db_primary: {
    kind: "db_primary",
    title: "PostgreSQL Primary",
    short: "PG Primary",
    group: "Storage & Caching",
    description: "Single writer. Writes cost ~2.5x a read. Optional Multi-AZ standby for failover.",
    defaults: { tier: "medium", standby: false, storageGb: 100 },
    baseMs: 1,
    serviceMs: { read: 6, write: 15, async: 15 },
    managed: false,
  },
  db_replica: {
    kind: "db_replica",
    title: "PostgreSQL Replica",
    short: "PG Replica",
    group: "Storage & Caching",
    description: "Read replica. Serves reads and must also replay every write it receives from the primary.",
    defaults: { tier: "medium" },
    baseMs: 1,
    serviceMs: { read: 6, repl: 4 },
    managed: false,
  },
  object_storage: {
    kind: "object_storage",
    title: "Object Storage",
    short: "S3 / GCS",
    group: "Storage & Caching",
    description: "Blob store (S3/GCS). High first-byte latency, practically unlimited throughput.",
    defaults: { share: 0.1, storedGb: 500 },
    baseMs: 20,
    serviceMs: { read: 5, write: 10 },
    managed: true,
  },
  nosql: {
    kind: "nosql",
    title: "NoSQL Store",
    short: "NoSQL",
    group: "Storage & Caching",
    description:
      "Sharded key-value store (DynamoDB, Cassandra). Scales out with shards, but a hot key overloads one shard however many you add.",
    defaults: { shards: 4, tier: "medium", replication: 3, hotKeySkew: 0.05 },
    baseMs: 1,
    serviceMs: { read: 2, write: 2, async: 2, repl: 2 },
    managed: false,
  },
  geo: {
    kind: "geo",
    title: "Global Traffic Manager",
    short: "Geo DNS",
    group: "Edge & Routing",
    description:
      "Routes users to a region (DNS / anycast). Active-active spreads users over every healthy region; failover sends everyone to the first region and moves them when it goes down.",
    defaults: { mode: "active_active", crossRegionMs: 80 },
    baseMs: 0,
    serviceMs: {},
    managed: true,
  },
  realtime: {
    kind: "realtime",
    title: "WebSocket Gateway",
    short: "WebSockets",
    group: "Compute & Async",
    description:
      "Holds open connections and pushes each inbound message to its recipients. Limited by connections per instance (memory) and by push work. Client traffic is messages sent per second; connected users = messages/s × seconds between a user's messages.",
    defaults: { instances: 2, tier: "medium", msgIntervalSec: 30, fanout: 20 },
    baseMs: 1,
    serviceMs: { read: 0.3, write: 0.3, async: 0.3 },
    managed: false,
  },
  search: {
    kind: "search",
    title: "Search Cluster",
    short: "Search",
    group: "Storage & Caching",
    description:
      "Elasticsearch / OpenSearch. Each query touches every shard, so more shards cost more per query; each write is indexed on every copy.",
    defaults: { nodes: 3, tier: "medium", shards: 3, replicas: 1, share: 0.2 },
    baseMs: 2,
    serviceMs: { read: 3, write: 4, async: 4 },
    managed: false,
  },
  external: {
    kind: "external",
    title: "Third-party API",
    short: "External",
    group: "External",
    description:
      "A provider you call but don't run (payments, SMS, maps). Its latency, error rate and quota are outside your control; retries add load.",
    defaults: { latencyMs: 120, errorRate: 0.005, quotaRps: 5000, retries: 1, pricePerMillion: 0 },
    baseMs: 0,
    serviceMs: {},
    managed: true,
  },
};

export const KIND_ORDER: NodeKind[] = [
  "client",
  "cdn",
  "gateway",
  "lb",
  "app",
  "queue",
  "worker",
  "cache",
  "db_primary",
  "db_replica",
  "object_storage",
  "nosql",
  "external",
  "geo",
  "realtime",
  "search",
];

export function isNodeKind(v: unknown): v is NodeKind {
  return typeof v === "string" && (KIND_ORDER as string[]).includes(v);
}

/** Numeric / enum bounds used to validate configs from URLs, rooms and LLM output. */
type FieldRule =
  | { type: "number"; min: number; max: number; integer?: boolean }
  | { type: "boolean" }
  | { type: "enum"; values: readonly string[] };

const TIER_RULE: FieldRule = { type: "enum", values: ["small", "medium", "large", "xlarge"] };

export const CONFIG_RULES: { [K in NodeKind]: Record<keyof NodeConfigMap[K], FieldRule> } = {
  client: {
    rps: { type: "number", min: 0, max: 200000, integer: true },
    readRatio: { type: "number", min: 0, max: 1 },
    payloadKb: { type: "number", min: 0.1, max: 10240 },
  },
  cdn: { hitRate: { type: "number", min: 0, max: 0.99 } },
  gateway: {
    rateLimit: { type: "boolean" },
    limitRps: { type: "number", min: 1, max: 1000000, integer: true },
  },
  lb: { algorithm: { type: "enum", values: ["round_robin", "least_conn"] } },
  app: {
    instances: { type: "number", min: 1, max: 200, integer: true },
    tier: TIER_RULE,
    calls: { type: "enum", values: ["split", "sequential", "parallel"] },
    autoscale: { type: "boolean" },
    maxInstances: { type: "number", min: 1, max: 200, integer: true },
    timeoutMs: { type: "number", min: 0, max: 60000, integer: true },
    circuitBreaker: { type: "boolean" },
  },
  queue: {
    brokers: { type: "number", min: 1, max: 30, integer: true },
    deadLetter: { type: "boolean" },
    retentionHours: { type: "number", min: 1, max: 720, integer: true },
  },
  worker: {
    instances: { type: "number", min: 1, max: 200, integer: true },
    tier: TIER_RULE,
    failureRate: { type: "number", min: 0, max: 0.5 },
    autoscale: { type: "boolean" },
    maxInstances: { type: "number", min: 1, max: 200, integer: true },
  },
  cache: {
    hitRate: { type: "number", min: 0, max: 0.99 },
    ttlSec: { type: "number", min: 1, max: 86400, integer: true },
    tier: TIER_RULE,
    replicas: { type: "number", min: 0, max: 5, integer: true },
  },
  db_primary: {
    tier: TIER_RULE,
    standby: { type: "boolean" },
    storageGb: { type: "number", min: 10, max: 65536, integer: true },
  },
  db_replica: { tier: TIER_RULE },
  object_storage: {
    share: { type: "number", min: 0, max: 1 },
    storedGb: { type: "number", min: 1, max: 10000000, integer: true },
  },
  nosql: {
    shards: { type: "number", min: 1, max: 256, integer: true },
    tier: TIER_RULE,
    replication: { type: "number", min: 1, max: 5, integer: true },
    hotKeySkew: { type: "number", min: 0, max: 0.9 },
  },
  external: {
    latencyMs: { type: "number", min: 1, max: 10000 },
    errorRate: { type: "number", min: 0, max: 0.5 },
    quotaRps: { type: "number", min: 0, max: 1000000, integer: true },
    retries: { type: "number", min: 0, max: 5, integer: true },
    pricePerMillion: { type: "number", min: 0, max: 100000 },
  },
  geo: {
    mode: { type: "enum", values: ["active_active", "failover"] },
    crossRegionMs: { type: "number", min: 0, max: 500, integer: true },
  },
  realtime: {
    instances: { type: "number", min: 1, max: 200, integer: true },
    tier: TIER_RULE,
    msgIntervalSec: { type: "number", min: 1, max: 3600, integer: true },
    fanout: { type: "number", min: 1, max: 100000, integer: true },
  },
  search: {
    nodes: { type: "number", min: 1, max: 100, integer: true },
    tier: TIER_RULE,
    shards: { type: "number", min: 1, max: 200, integer: true },
    replicas: { type: "number", min: 0, max: 5, integer: true },
    share: { type: "number", min: 0, max: 1 },
  },
};

/**
 * Merge an untrusted partial config onto defaults (or an existing config),
 * dropping unknown keys and clamping values into range.
 */
export function sanitizeConfig<K extends NodeKind>(
  kind: K,
  input: unknown,
  base: NodeConfigMap[K] = SPECS[kind].defaults as NodeConfigMap[K],
): NodeConfigMap[K] {
  const out = { ...base } as Record<string, unknown>;
  if (!input || typeof input !== "object") return out as unknown as NodeConfigMap[K];
  const rules = CONFIG_RULES[kind] as Record<string, FieldRule>;
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    // Own properties only: keys like "constructor" or "__proto__" must not resolve to Object.prototype.
    if (!Object.hasOwn(rules, key)) continue;
    const rule = rules[key];
    if (rule.type === "number") {
      const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
      if (!Number.isFinite(n)) continue;
      let v = Math.min(rule.max, Math.max(rule.min, n));
      if (rule.integer) v = Math.round(v);
      out[key] = v;
    } else if (rule.type === "boolean") {
      if (typeof raw === "boolean") out[key] = raw;
    } else if (typeof raw === "string" && rule.values.includes(raw)) {
      out[key] = raw;
    }
  }
  return out as unknown as NodeConfigMap[K];
}

/** True if `key` is a configurable field of `kind`. */
export function isConfigKey(kind: NodeKind, key: string): boolean {
  return Object.hasOwn(CONFIG_RULES[kind], key);
}

export function nextTier(t: Tier): Tier | null {
  const order: Tier[] = ["small", "medium", "large", "xlarge"];
  const i = order.indexOf(t);
  return i < order.length - 1 ? order[i + 1] : null;
}
