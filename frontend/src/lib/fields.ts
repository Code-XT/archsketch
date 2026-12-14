import type { NodeKind } from "@/engine/types";

export type Field =
  | {
      key: string;
      label: string;
      type: "slider";
      min: number;
      max: number;
      step: number;
      scale?: "log";
      unit?: "pct" | "rps" | "s" | "kb" | "gb" | "ms" | "quota" | "usdPerM";
    }
  | { key: string; label: string; type: "toggle"; hint?: string }
  | { key: string; label: string; type: "select"; options: { value: string; label: string }[] };

const tier: Field = {
  key: "tier",
  label: "Instance size",
  type: "select",
  options: [
    { value: "small", label: "Small (2 vCPU / 4 GB)" },
    { value: "medium", label: "Medium (4 vCPU / 16 GB)" },
    { value: "large", label: "Large (8 vCPU / 32 GB)" },
    { value: "xlarge", label: "XLarge (16 vCPU / 64 GB)" },
  ],
};

export const FIELDS: Record<NodeKind, Field[]> = {
  client: [
    { key: "rps", label: "Peak traffic", type: "slider", min: 100, max: 200000, step: 1, scale: "log", unit: "rps" },
    { key: "readRatio", label: "Reads", type: "slider", min: 0, max: 1, step: 0.01, unit: "pct" },
    { key: "payloadKb", label: "Response size", type: "slider", min: 0.5, max: 512, step: 0.5, scale: "log", unit: "kb" },
  ],
  cdn: [{ key: "hitRate", label: "Edge hit rate", type: "slider", min: 0, max: 0.99, step: 0.01, unit: "pct" }],
  gateway: [
    { key: "rateLimit", label: "Rate limiting", type: "toggle", hint: "Reject traffic above the limit with HTTP 429" },
    { key: "limitRps", label: "Limit", type: "slider", min: 100, max: 1000000, step: 1, scale: "log", unit: "rps" },
  ],
  lb: [
    {
      key: "algorithm",
      label: "Algorithm",
      type: "select",
      options: [
        { value: "round_robin", label: "Round-robin" },
        { value: "least_conn", label: "Least connections" },
      ],
    },
  ],
  app: [
    { key: "instances", label: "Instances", type: "slider", min: 1, max: 60, step: 1 },
    tier,
    {
      key: "calls",
      label: "Calls to other services",
      type: "select",
      options: [
        { value: "split", label: "Split: each request calls one of them" },
        { value: "parallel", label: "All, in parallel" },
        { value: "sequential", label: "All, one after another" },
      ],
    },
  ],
  queue: [
    { key: "brokers", label: "Brokers", type: "slider", min: 1, max: 12, step: 1 },
    { key: "deadLetter", label: "Dead-letter queue", type: "toggle", hint: "Parks failed messages; never used as a write path" },
    { key: "retentionHours", label: "Retention (hours)", type: "slider", min: 1, max: 720, step: 1 },
  ],
  worker: [
    { key: "instances", label: "Instances", type: "slider", min: 1, max: 60, step: 1 },
    tier,
    { key: "failureRate", label: "Permanent failures", type: "slider", min: 0, max: 0.2, step: 0.001, unit: "pct" },
  ],
  cache: [
    { key: "hitRate", label: "Hit rate", type: "slider", min: 0, max: 0.99, step: 0.01, unit: "pct" },
    { key: "ttlSec", label: "TTL", type: "slider", min: 1, max: 86400, step: 1, scale: "log", unit: "s" },
    tier,
    { key: "replicas", label: "Replicas", type: "slider", min: 0, max: 5, step: 1 },
  ],
  db_primary: [
    tier,
    { key: "standby", label: "Multi-AZ standby", type: "toggle", hint: "Automatic failover; doubles instance cost" },
    { key: "storageGb", label: "Storage", type: "slider", min: 10, max: 16384, step: 10, scale: "log", unit: "gb" },
  ],
  db_replica: [tier],
  object_storage: [
    { key: "share", label: "Requests touching a blob", type: "slider", min: 0, max: 1, step: 0.01, unit: "pct" },
    { key: "storedGb", label: "Stored data", type: "slider", min: 1, max: 1000000, step: 1, scale: "log", unit: "gb" },
  ],
  nosql: [
    { key: "shards", label: "Shards", type: "slider", min: 1, max: 256, step: 1, scale: "log" },
    { key: "replication", label: "Copies of each shard", type: "slider", min: 1, max: 5, step: 1 },
    { ...tier, label: "Node size" },
    { key: "hotKeySkew", label: "Hot-key skew", type: "slider", min: 0, max: 0.9, step: 0.01, unit: "pct" },
  ],
  external: [
    { key: "latencyMs", label: "Typical response time", type: "slider", min: 5, max: 5000, step: 1, scale: "log", unit: "ms" },
    { key: "errorRate", label: "Provider errors", type: "slider", min: 0, max: 0.5, step: 0.001, unit: "pct" },
    { key: "quotaRps", label: "Quota", type: "slider", min: 0, max: 50000, step: 100, unit: "quota" },
    { key: "retries", label: "Retries per failed call", type: "slider", min: 0, max: 5, step: 1 },
    { key: "pricePerMillion", label: "Price", type: "slider", min: 0, max: 500, step: 1, unit: "usdPerM" },
  ],
};
