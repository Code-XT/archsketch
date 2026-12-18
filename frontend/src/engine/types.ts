/**
 * Core graph model shared by the simulator, auditor, patcher and share codec.
 * The engine is pure TypeScript with no React / DOM dependencies.
 */

export type NodeKind =
  | "client"
  | "cdn"
  | "gateway"
  | "lb"
  | "app"
  | "queue"
  | "worker"
  | "cache"
  | "db_primary"
  | "db_replica"
  | "object_storage"
  | "nosql"
  | "external"
  | "geo"
  | "realtime"
  | "search";

export type Tier = "small" | "medium" | "large" | "xlarge";
export const TIERS: readonly Tier[] = ["small", "medium", "large", "xlarge"];

export interface ClientConfig {
  /** Peak offered load, requests per second. */
  rps: number;
  /** Fraction of requests that are reads (0..1). */
  readRatio: number;
  /** Average response payload in KB (drives bandwidth cost). */
  payloadKb: number;
}
export interface CdnConfig {
  /** Fraction of reads served from the edge (0..1). */
  hitRate: number;
}
export interface GatewayConfig {
  rateLimit: boolean;
  limitRps: number;
}
export interface LbConfig {
  algorithm: "round_robin" | "least_conn";
}
/** How a service calls several downstream services (other services or third-party APIs). */
export type CallMode = "split" | "sequential" | "parallel";
/** Autoscaling fields shared by app servers and worker pools; `instances` is the minimum. */
export interface ScalingConfig {
  autoscale: boolean;
  maxInstances: number;
}
/** Protection on calls to other services (synchronous calls only). */
export interface CallGuardConfig {
  /** Give up on a call after this long (0 = wait forever). */
  timeoutMs: number;
  /** Fail fast while a dependency is failing most calls, instead of piling on. */
  circuitBreaker: boolean;
}
export interface AppConfig extends ScalingConfig, CallGuardConfig {
  instances: number;
  tier: Tier;
  /**
   * split: each request goes to one downstream service (load is divided).
   * sequential / parallel: each request calls every downstream service, one after
   * another (latencies add up) or all at once (the slowest call sets the latency).
   */
  calls: CallMode;
}
export interface QueueConfig {
  brokers: number;
  /** Marks this queue as a dead-letter queue (never used as a primary write path). */
  deadLetter: boolean;
  retentionHours: number;
}
export interface WorkerConfig extends ScalingConfig {
  instances: number;
  tier: Tier;
  /** Fraction of messages that fail permanently (poison / declined) and go to the DLQ. */
  failureRate: number;
}
export interface CacheConfig {
  /** Steady-state hit rate for warm keys (0..1). */
  hitRate: number;
  ttlSec: number;
  tier: Tier;
  /** Read replicas (0 = single node). */
  replicas: number;
}
export interface DbPrimaryConfig {
  tier: Tier;
  /** Synchronous Multi-AZ standby (automatic failover). */
  standby: boolean;
  storageGb: number;
}
export interface DbReplicaConfig {
  tier: Tier;
}
export interface ObjectStorageConfig {
  /** Fraction of upstream requests that also touch a blob (GET for reads, PUT for writes). */
  share: number;
  storedGb: number;
}

export interface NoSqlConfig {
  /** Partitions the key space is spread over. */
  shards: number;
  tier: Tier;
  /** Copies of every shard. Reads use any copy; every write lands on all of them. */
  replication: number;
  /** Extra share of traffic that lands on the hottest shard (0 = perfectly even keys). */
  hotKeySkew: number;
}
export interface ExternalConfig {
  /** Typical (median) response time of the provider. */
  latencyMs: number;
  /** Fraction of calls the provider fails (5xx, timeouts). */
  errorRate: number;
  /** Provider quota in calls/s; 0 means no quota. Calls above it are rejected. */
  quotaRps: number;
  /** Times a caller retries a failed call. Retries add load and can trip the quota. */
  retries: number;
  /** USD per million calls (0 = flat fee or not billed per call). */
  pricePerMillion: number;
}

export interface GeoConfig {
  /** active_active: users go to their nearest healthy region. failover: one region serves, the next takes over. */
  mode: "active_active" | "failover";
  /** Extra latency for users served by a region far from them (failover traffic). */
  crossRegionMs: number;
}
export interface RealtimeConfig {
  instances: number;
  tier: Tier;
  /**
   * Seconds between two messages from the same user. Connected users = message
   * rate × this, so connections follow traffic (spikes, regional failover).
   */
  msgIntervalSec: number;
  /** Recipients each inbound message is pushed to (chat room size, followers online...). */
  fanout: number;
}
export interface SearchConfig {
  /** Data nodes in the cluster. */
  nodes: number;
  tier: Tier;
  /** Primary shards per index. Every query touches all of them. */
  shards: number;
  /** Replica copies of each shard. Add read capacity and redundancy; every write is indexed on each. */
  replicas: number;
  /** Fraction of upstream requests that search (reads) or index (writes). */
  share: number;
}

export interface NodeConfigMap {
  client: ClientConfig;
  cdn: CdnConfig;
  gateway: GatewayConfig;
  lb: LbConfig;
  app: AppConfig;
  queue: QueueConfig;
  worker: WorkerConfig;
  cache: CacheConfig;
  db_primary: DbPrimaryConfig;
  db_replica: DbReplicaConfig;
  object_storage: ObjectStorageConfig;
  nosql: NoSqlConfig;
  external: ExternalConfig;
  geo: GeoConfig;
  realtime: RealtimeConfig;
  search: SearchConfig;
}

export interface XY {
  x: number;
  y: number;
}

export interface SimNodeOf<K extends NodeKind> {
  id: string;
  kind: K;
  label: string;
  config: NodeConfigMap[K];
  /** Chaos: node killed. */
  down?: boolean;
  /** Chaos (clients only): 5x flash-sale spike. */
  spike?: boolean;
  /** Chaos: partial faults (degraded rather than dead). */
  faults?: NodeFaults;
  /** Canvas position; ignored by the engine. */
  position?: XY;
}

export type SimNode = { [K in NodeKind]: SimNodeOf<K> }[NodeKind];

export interface SimEdge {
  id: string;
  source: string;
  target: string;
  /** Chaos: network faults on this connection. */
  faults?: EdgeFaults;
}

export interface SimGraph {
  nodes: SimNode[];
  edges: SimEdge[];
  /** Chaos affecting the whole system. */
  chaos?: GlobalChaos;
  /** Service level objective the design is graded against in chaos runs. */
  slo?: Slo;
}

/**
 * Partial faults on a component. Each acts through the model, not as a label:
 * capacity, service time, failure, routing or latency.
 */
export interface NodeFaults {
  /** Infrastructure: share of instances / servers lost (crashed hosts, lost zone). 0–0.9 */
  capacityLoss?: number;
  /** Infrastructure: everything N× slower (CPU starved, noisy neighbour, slow disk). 1–20 */
  slowdown?: number;
  /** Application / dependency: share of requests that fail (bad deploy, brownout). 0–1 */
  errorRate?: number;
  /** Application: stop-the-world pauses (GC, fork) adding to the slowest requests, ms. 0–5000 */
  pauseMs?: number;
  /** Data: share of the cache hit rate lost (flush, cold restart, purge). 0–1 */
  hitRateLoss?: number;
  /** Data: replica too far behind to serve reads; reads go elsewhere. */
  replicaLag?: boolean;
  /** Data: writes rejected (disk full, read-only failover state). */
  readOnly?: boolean;
  /** Data: hot key; share of traffic piling onto one shard. 0–0.95 */
  hotKey?: number;
  /** Data: share of messages that fail processing every time (poison messages). 0–1 */
  poisonRate?: number;
  /** Dependency: share of the provider's quota taken away (rate limit tightened). 0–0.95 */
  quotaCut?: number;
  /** Application (clients): how many times clients retry a failed request. 0–5 */
  retryStorm?: number;
}

export interface EdgeFaults {
  /** Network partition: nothing gets through. */
  cut?: boolean;
  /** Added latency per call, ms. 0–5000 */
  latencyMs?: number;
  /** Packet loss: retransmits add latency and some calls fail. 0–0.5 */
  lossRate?: number;
}

export interface GlobalChaos {
  /** Multiplies every client's traffic (load tests). 0.1–20 */
  trafficMultiplier?: number;
  /** Autoscalers cannot add or remove instances (cloud control-plane outage). */
  scalingFrozen?: boolean;
}

export interface Slo {
  /** Share of requests that must succeed, e.g. 0.999. */
  availability: number;
  /** 99% of requests must be faster than this, ms. */
  p99Ms: number;
}

/** Request classes flowing through the graph. */
export type FlowClass = "read" | "write" | "async" | "repl";
export const FLOW_CLASSES: readonly FlowClass[] = ["read", "write", "async", "repl"];
export type ClassVec = Record<FlowClass, number>;

export type NodeStatus = "idle" | "healthy" | "warm" | "hot" | "overloaded" | "down";
export type LatencyBand = "idle" | "green" | "amber" | "red";

export interface QueueMetrics {
  backlog: number;
  consumeRps: number;
  consumerCapacityRps: number;
  /** Net backlog change per second (positive = falling behind). */
  growthRps: number;
  lagSec: number;
}

export interface NodeMetrics {
  id: string;
  kind: NodeKind;
  /** Arrivals per class (req/s). */
  arrivals: ClassVec;
  inRps: number;
  servedRps: number;
  droppedRps: number;
  /** Requests rejected by a rate limiter (HTTP 429). */
  throttledRps: number;
  /** Max sustainable req/s at the current request mix (Infinity for managed edge services). */
  capacityRps: number;
  /** Offered load / capacity. >1 means the node is overloaded and dropping. */
  demand: number;
  /** Busy fraction of servers (0..1). */
  utilization: number;
  servers: number;
  /** This node's own sojourn time (service + queueing wait). */
  p50Ms: number;
  p99Ms: number;
  /** Latency including everything synchronously downstream of this node. */
  e2eP50Ms: number;
  e2eP99Ms: number;
  /** Fraction of requests arriving here that ultimately fail (dropped here or downstream). */
  failRate: number;
  status: NodeStatus;
  queue?: QueueMetrics;
  effectiveHitRate?: number;
  /** Messages lost because a worker has no dead-letter queue (msg/s). */
  lostRps?: number;
  /** Third-party API: calls including retries, and how much of the quota they use. */
  external?: { attemptsRps: number; quotaUse: number; callFailRate: number };
  /** NoSQL store: share of traffic on the hottest shard. */
  hotShardShare?: number;
  /** Autoscaled pools: instances running now, the target, and the configured bounds. */
  autoscale?: { current: number; desired: number; min: number; max: number; avgInstances: number };
  /** WebSocket gateway: connections held vs. what the instances can hold, and pushes per second. */
  realtime?: { connections: number; connectionLimit: number; deliveriesPerSec: number };
  /** Calls this service has stopped making because their circuit breaker is open (target node ids). */
  openCircuits?: string[];
  /** Fraction of this service's calls that time out. */
  timeoutRate?: number;
  /** A partial fault is active on this component. */
  faulted?: boolean;
  /** Clients retrying failures: attempts sent per user request. */
  retryAmplification?: number;
}

export interface EdgeMetrics {
  id: string;
  rps: number;
  latencyMs: number;
  band: LatencyBand;
  /** Edge crosses an async boundary (queue consumption / replication). */
  async: boolean;
  /** A network fault is active on this connection. */
  faulted?: boolean;
}

export interface CostLine {
  nodeId: string | null;
  label: string;
  category: CostCategory;
  monthly: number;
}
export type CostCategory = "compute" | "database" | "cache" | "messaging" | "network" | "storage";

export interface CostBreakdown {
  total: number;
  byCategory: Record<CostCategory, number>;
  lines: CostLine[];
}

export interface SimSummary {
  offeredRps: number;
  successRps: number;
  failedRps: number;
  throttledRps: number;
  successRate: number;
  p50Ms: number;
  p99Ms: number;
  /** Most saturated node (highest demand), if any is meaningfully loaded. */
  bottleneckId: string | null;
  asyncLostRps: number;
}

export interface SimResult {
  nodes: Record<string, NodeMetrics>;
  edges: Record<string, EdgeMetrics>;
  summary: SimSummary;
  cost: CostBreakdown;
  /** Edges ignored because they close a cycle. */
  cycleEdges: string[];
}

export interface SimState {
  /** Queue backlog (messages) by queue node id. */
  backlog: Record<string, number>;
  /** Instances currently running for autoscaled pools (may lag behind the target). */
  scaled?: Record<string, number>;
}
