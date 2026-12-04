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
      unit?: "pct" | "rps" | "s" | "kb" | "gb";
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
  app: [{ key: "instances", label: "Instances", type: "slider", min: 1, max: 60, step: 1 }, tier],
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
};
