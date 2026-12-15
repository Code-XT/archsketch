/**
 * Monthly cloud cost estimate (USD, on-demand list prices rounded to typical
 * AWS / GCP figures). Provisioned resources are billed at 730 h/month whether
 * or not they are healthy; request and bandwidth charges use average traffic,
 * assumed to be AVG_TO_PEAK × the simulated peak.
 */
import type { CostBreakdown, CostCategory, CostLine, SimGraph, SimResult, Tier } from "./types";

export const HOURS_PER_MONTH = 730;
export const SECONDS_PER_MONTH = HOURS_PER_MONTH * 3600;
/** Average traffic over a month relative to the configured peak RPS. */
export const AVG_TO_PEAK = 0.3;

export const PRICES = {
  instance: { small: 35, medium: 70, large: 140, xlarge: 280 } as Record<Tier, number>,
  postgres: { small: 120, medium: 350, large: 700, xlarge: 1400 } as Record<Tier, number>,
  pgStoragePerGb: 0.115,
  redis: { small: 50, medium: 160, large: 320, xlarge: 640 } as Record<Tier, number>,
  /** One NoSQL node (a copy of one shard), DynamoDB-provisioned / Cassandra-node equivalent. */
  nosqlNode: { small: 60, medium: 120, large: 240, xlarge: 480 } as Record<Tier, number>,
  /** Managed OpenSearch data node with its storage. */
  searchNode: { small: 110, medium: 260, large: 520, xlarge: 1040 } as Record<Tier, number>,
  kafkaBroker: 150,
  kafkaPerMillionMsgs: 0.01,
  lbBase: 22,
  /** Per load-balancer capacity unit hour; ~50 avg req/s per LCU. */
  lbLcuHour: 0.008,
  gatewayPerMillion: 1.0,
  cdnPerMillion: 0.75,
  egressPerGb: 0.085,
  s3PerGb: 0.023,
  s3GetPerMillion: 0.4,
  s3PutPerMillion: 5.0,
};

/** Converts a peak req/s figure into requests per month at average load. */
export const monthlyRequests = (peakRps: number) => peakRps * AVG_TO_PEAK * SECONDS_PER_MONTH;

export function estimateCost(graph: SimGraph, result: SimResult): CostBreakdown {
  const lines: CostLine[] = [];
  const push = (nodeId: string | null, label: string, category: CostCategory, monthly: number) => {
    if (monthly > 0) lines.push({ nodeId, label, category, monthly });
  };

  for (const n of graph.nodes) {
    const m = result.nodes[n.id];
    const inRps = m?.inRps ?? 0;
    switch (n.kind) {
      case "app":
      case "worker": {
        // Autoscaled pools are billed for what they run at average load, not at peak.
        const a = m?.autoscale;
        const count = a ? a.avgInstances : n.config.instances;
        const label = a ? `${n.label}: ~${count}× ${n.config.tier} on average (autoscaled ${a.min}–${a.max})` : `${n.label}: ${count}× ${n.config.tier}`;
        push(n.id, label, "compute", count * PRICES.instance[n.config.tier]);
        break;
      }
      case "realtime": {
        push(n.id, `${n.label}: ${n.config.instances}× ${n.config.tier}`, "compute", n.config.instances * PRICES.instance[n.config.tier]);
        // Pushes are small (~0.5 KB with framing).
        const gb = (monthlyRequests(m?.realtime?.deliveriesPerSec ?? 0) * 0.5) / (1024 * 1024);
        push(n.id, `${n.label}: ${Math.round(gb).toLocaleString("en-US")} GB of pushes`, "network", gb * PRICES.egressPerGb);
        break;
      }
      case "search":
        push(n.id, `${n.label}: ${n.config.nodes} × ${n.config.tier} data nodes`, "database", n.config.nodes * PRICES.searchNode[n.config.tier]);
        break;
      case "db_primary": {
        const inst = PRICES.postgres[n.config.tier] * (n.config.standby ? 2 : 1);
        push(n.id, `${n.label}: ${n.config.tier}${n.config.standby ? " + Multi-AZ standby" : ""}`, "database", inst);
        push(n.id, `${n.label}: ${n.config.storageGb} GB storage`, "storage", n.config.storageGb * PRICES.pgStoragePerGb * (n.config.standby ? 2 : 1));
        break;
      }
      case "db_replica":
        push(n.id, `${n.label}: ${n.config.tier}`, "database", PRICES.postgres[n.config.tier]);
        break;
      case "cache":
        push(n.id, `${n.label}: ${n.config.tier} × ${1 + n.config.replicas} node(s)`, "cache", PRICES.redis[n.config.tier] * (1 + n.config.replicas));
        break;
      case "queue":
        push(
          n.id,
          `${n.label}: ${n.config.brokers} broker(s)`,
          "messaging",
          n.config.brokers * PRICES.kafkaBroker + (monthlyRequests(inRps) / 1e6) * PRICES.kafkaPerMillionMsgs,
        );
        break;
      case "lb": {
        const lcu = Math.max(1, (inRps * AVG_TO_PEAK) / 50);
        push(n.id, `${n.label}: base + ${Math.round(lcu)} LCU`, "network", PRICES.lbBase + lcu * PRICES.lbLcuHour * HOURS_PER_MONTH);
        break;
      }
      case "gateway":
        push(n.id, `${n.label}: requests`, "network", (monthlyRequests(inRps) / 1e6) * PRICES.gatewayPerMillion);
        break;
      case "cdn":
        push(n.id, `${n.label}: requests`, "network", (monthlyRequests(inRps) / 1e6) * PRICES.cdnPerMillion);
        break;
      case "object_storage": {
        const a = m?.arrivals;
        const gets = a ? a.read : 0;
        const puts = a ? a.write + a.async : 0;
        push(n.id, `${n.label}: ${n.config.storedGb} GB`, "storage", n.config.storedGb * PRICES.s3PerGb);
        push(
          n.id,
          `${n.label}: requests`,
          "storage",
          (monthlyRequests(gets) / 1e6) * PRICES.s3GetPerMillion + (monthlyRequests(puts) / 1e6) * PRICES.s3PutPerMillion,
        );
        break;
      }
      case "nosql": {
        const nodes = n.config.shards * n.config.replication;
        push(n.id, `${n.label}: ${n.config.shards} shards × ${n.config.replication} copies, ${n.config.tier}`, "database", nodes * PRICES.nosqlNode[n.config.tier]);
        break;
      }
      case "external": {
        const calls = m?.external?.attemptsRps ?? inRps;
        push(n.id, `${n.label}: API calls`, "network", (monthlyRequests(calls) / 1e6) * n.config.pricePerMillion);
        break;
      }
      case "client": {
        // Response egress for successfully served requests.
        const ok = (m?.inRps ?? 0) * (1 - (m?.failRate ?? 0));
        const gb = (monthlyRequests(ok) * n.config.payloadKb) / (1024 * 1024);
        push(n.id, `${n.label}: ${Math.round(gb).toLocaleString("en-US")} GB egress`, "network", gb * PRICES.egressPerGb);
        break;
      }
    }
  }

  const byCategory: Record<CostCategory, number> = { compute: 0, database: 0, cache: 0, messaging: 0, network: 0, storage: 0 };
  for (const l of lines) byCategory[l.category] += l.monthly;
  const total = lines.reduce((a, l) => a + l.monthly, 0);
  return { total, byCategory, lines: lines.sort((a, b) => b.monthly - a.monthly) };
}
