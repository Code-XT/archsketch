/**
 * Ready-made game days and load tests. Each picks its targets from the design
 * (the busiest database, every third-party API, the first region...) or says
 * why it does not apply.
 */
import { FAILOVER_SEC, type ChaosEvent, type Scenario } from "./chaos";
import { withoutChaos } from "./faults";
import { simulate } from "./simulate";
import type { NodeKind, SimGraph, SimNode, SimResult } from "./types";

export type ScenarioKind = "load" | "failure";

export interface ScenarioTemplate {
  id: string;
  name: string;
  kind: ScenarioKind;
  /** What it tests, before it is built for a design. */
  blurb: string;
  build: (g: SimGraph, r: SimResult) => Scenario | { unavailable: string };
}

const MIN = 60;
const label = (n: SimNode) => n.label;

function busiest(g: SimGraph, r: SimResult, kinds: NodeKind[]): SimNode | undefined {
  return g.nodes
    .filter((n) => kinds.includes(n.kind))
    .sort((a, b) => (r.nodes[b.id]?.inRps ?? 0) - (r.nodes[a.id]?.inRps ?? 0))[0];
}

const ev = (id: string, labelText: string, atSec: number, durationSec: number, action: ChaosEvent["action"], recoverSec?: number): ChaosEvent => ({
  id,
  label: labelText,
  atSec,
  durationSec,
  action,
  recoverSec,
});

export const SCENARIOS: ScenarioTemplate[] = [
  {
    id: "black-friday",
    name: "Black Friday",
    kind: "load",
    blurb: "Traffic climbs to 4× over five minutes, holds for ten, then eases off.",
    build: () => ({
      id: "black-friday",
      name: "Black Friday",
      summary: "Traffic climbs to 4× over five minutes, holds for ten minutes, then eases off. Autoscalers and queues have to keep up.",
      durationSec: 20 * MIN,
      traffic: { kind: "ramp", from: 1, to: 4, upSec: 5 * MIN, holdSec: 10 * MIN },
      events: [],
    }),
  },
  {
    id: "breaking-point",
    name: "Find the breaking point",
    kind: "load",
    blurb: "Traffic rises steadily from 1× to 10× until something gives.",
    build: () => ({
      id: "breaking-point",
      name: "Find the breaking point",
      summary: "Traffic rises steadily from today's level to 10× over ten minutes. The first SLO breach marks how far the design goes.",
      durationSec: 10 * MIN,
      traffic: { kind: "climb", from: 1, to: 10 },
      events: [],
    }),
  },
  {
    id: "soak",
    name: "Soak test",
    kind: "load",
    blurb: "1.5× traffic for half an hour: slow leaks like growing backlogs show up.",
    build: () => ({
      id: "soak",
      name: "Soak test",
      summary: "1.5× traffic for thirty minutes. Problems that only show over time, like a backlog that grows slowly, surface here.",
      durationSec: 30 * MIN,
      traffic: { kind: "steady", level: 1.5 },
      events: [],
    }),
  },
  {
    id: "daily-wave",
    name: "Daily traffic wave",
    kind: "load",
    blurb: "Traffic swings between 0.4× and 2× like a day compressed into minutes.",
    build: () => ({
      id: "daily-wave",
      name: "Daily traffic wave",
      summary: "Traffic swings from 0.4× to 2× and back three times, like a day compressed into ten minutes. Autoscalers must follow it both ways.",
      durationSec: 30 * MIN,
      traffic: { kind: "wave", low: 0.4, high: 2, periodSec: 10 * MIN },
      events: [],
    }),
  },
  {
    id: "zone-outage",
    name: "Availability zone outage",
    kind: "failure",
    blurb: "One of three zones goes dark: single-instance components die, pools lose a third.",
    build: () => ({
      id: "zone-outage",
      name: "Availability zone outage",
      summary: `At 2 minutes one of three availability zones fails for 8 minutes. Anything with a single instance there goes down, pools lose a third of their capacity, and Multi-AZ databases fail over (${FAILOVER_SEC} s).`,
      durationSec: 15 * MIN,
      traffic: { kind: "steady", level: 1 },
      events: [ev("zone", "Zone outage", 2 * MIN, 8 * MIN, { type: "zone" })],
    }),
  },
  {
    id: "region-outage",
    name: "Region outage",
    kind: "failure",
    blurb: "A whole region goes offline; the others must take its users.",
    build: (g) => {
      const geo = g.nodes.find((n) => n.kind === "geo");
      const regions = geo ? g.edges.filter((e) => e.source === geo.id).map((e) => g.nodes.find((n) => n.id === e.target)!) : [];
      if (regions.length < 2) return { unavailable: "Needs a Global Traffic Manager routing to at least two regions." };
      const region = regions[0];
      return {
        id: "region-outage",
        name: "Region outage",
        summary: `At 2 minutes ${label(region)} goes offline for 8 minutes. ${label(geo!)} sends its users to the other regions, which pay the extra distance.`,
        durationSec: 15 * MIN,
        traffic: { kind: "steady", level: 1 },
        events: [ev("region", `${label(region)} offline`, 2 * MIN, 8 * MIN, { type: "outage", nodeId: region.id })],
      };
    },
  },
  {
    id: "db-failover",
    name: "Database failover",
    kind: "failure",
    blurb: "The busiest primary database crashes; a standby takes a minute, no standby takes much longer.",
    build: (g, r) => {
      const db = busiest(g, r, ["db_primary"]);
      if (!db || db.kind !== "db_primary") return { unavailable: "Needs a PostgreSQL primary." };
      const down = db.config.standby ? FAILOVER_SEC : 6 * MIN;
      return {
        id: "db-failover",
        name: "Database failover",
        summary: db.config.standby
          ? `At 2 minutes ${label(db)} crashes and fails over to its standby, which takes ${FAILOVER_SEC} s.`
          : `At 2 minutes ${label(db)} crashes. With no standby it is down for 6 minutes while it is restored.`,
        durationSec: 12 * MIN,
        traffic: { kind: "steady", level: 1 },
        events: [ev("db", `${label(db)} down`, 2 * MIN, down, { type: "outage", nodeId: db.id })],
      };
    },
  },
  {
    id: "bad-deploy",
    name: "Bad deploy and rollback",
    kind: "failure",
    blurb: "A release makes the busiest service fail a quarter of requests until it is rolled back.",
    build: (g, r) => {
      const app = busiest(g, r, ["app"]);
      if (!app) return { unavailable: "Needs an App Server or service." };
      return {
        id: "bad-deploy",
        name: "Bad deploy and rollback",
        summary: `At 2 minutes a release makes ${label(app)} fail 25% of requests. It is rolled back after 4 minutes.`,
        durationSec: 10 * MIN,
        traffic: { kind: "steady", level: 1 },
        events: [ev("deploy", `${label(app)} returns errors`, 2 * MIN, 4 * MIN, { type: "node", nodeId: app.id, faults: { errorRate: 0.25 } })],
      };
    },
  },
  {
    id: "retry-storm",
    name: "Retry storm",
    kind: "failure",
    blurb: "Errors make every client retry three times, piling load onto a struggling service.",
    build: (g, r) => {
      const app = busiest(g, r, ["app"]);
      const clients = g.nodes.filter((n) => n.kind === "client");
      if (!app || !clients.length) return { unavailable: "Needs Client Traffic and an App Server." };
      return {
        id: "retry-storm",
        name: "Retry storm",
        summary: `At 2 minutes ${label(app)} starts failing 30% of requests and every client retries failures up to 3 times. The retries add load exactly when it hurts. It lasts 4 minutes.`,
        durationSec: 10 * MIN,
        traffic: { kind: "steady", level: 1 },
        events: [
          ev("errors", `${label(app)} returns errors`, 2 * MIN, 4 * MIN, { type: "node", nodeId: app.id, faults: { errorRate: 0.3 } }),
          ...clients.map((c, i) => ev(`retry-${i}`, `${label(c)} retries ×3`, 2 * MIN, 4 * MIN, { type: "node", nodeId: c.id, faults: { retryStorm: 3 } })),
        ],
      };
    },
  },
  {
    id: "brownout",
    name: "Dependency brownout",
    kind: "failure",
    blurb: "Every third-party API turns slow and flaky for six minutes.",
    build: (g) => {
      const ext = g.nodes.filter((n) => n.kind === "external");
      if (!ext.length) return { unavailable: "Needs a Third-party API." };
      return {
        id: "brownout",
        name: "Dependency brownout",
        summary: `At 2 minutes ${ext.map(label).join(", ")} ${ext.length > 1 ? "turn" : "turns"} slow (3×) and fail 40% of calls for 6 minutes. Retries, quotas, timeouts and circuit breakers decide how much leaks through.`,
        durationSec: 12 * MIN,
        traffic: { kind: "steady", level: 1 },
        events: ext.map((n, i) =>
          ev(`brownout-${i}`, `${label(n)} slow and flaky`, 2 * MIN, 6 * MIN, { type: "node", nodeId: n.id, faults: { errorRate: 0.4, slowdown: 3 } }),
        ),
      };
    },
  },
  {
    id: "cache-stampede",
    name: "Cache stampede",
    kind: "failure",
    blurb: "Every cache is flushed while users reconnect at once; the databases take the hit.",
    build: (g) => {
      const caches = g.nodes.filter((n) => n.kind === "cache" || n.kind === "cdn");
      if (!caches.length) return { unavailable: "Needs a Redis Cache or CDN." };
      return {
        id: "cache-stampede",
        name: "Cache stampede",
        summary: `At 2 minutes ${caches.map(label).join(", ")} ${caches.length > 1 ? "are" : "is"} flushed and users reconnect at once (1.5× traffic for 2 minutes). The caches warm up again over 3 minutes.`,
        durationSec: 10 * MIN,
        traffic: { kind: "steady", level: 1 },
        events: [
          ...caches.map((n, i) => ev(`flush-${i}`, `${label(n)} flushed`, 2 * MIN, 0, { type: "node", nodeId: n.id, faults: { hitRateLoss: 1 } }, 3 * MIN)),
          ev("herd", "Users reconnect (1.5×)", 2 * MIN, 2 * MIN, { type: "traffic", multiplier: 1.5 }),
        ],
      };
    },
  },
  {
    id: "partition",
    name: "Network partition",
    kind: "failure",
    blurb: "The busiest link between two services is cut for three minutes.",
    build: (g, r) => {
      const inner = g.edges
        .filter((e) => {
          const s = g.nodes.find((n) => n.id === e.source);
          return s && s.kind !== "client" && s.kind !== "geo" && !r.edges[e.id]?.async;
        })
        .sort((a, b) => (r.edges[b.id]?.rps ?? 0) - (r.edges[a.id]?.rps ?? 0))[0];
      if (!inner || !(r.edges[inner.id]?.rps > 0)) return { unavailable: "Needs traffic flowing between two components." };
      const from = g.nodes.find((n) => n.id === inner.source)!;
      const to = g.nodes.find((n) => n.id === inner.target)!;
      return {
        id: "partition",
        name: "Network partition",
        summary: `At 2 minutes the network between ${label(from)} and ${label(to)} is cut for 3 minutes. Callers with another route use it; the rest wait for their timeouts.`,
        durationSec: 8 * MIN,
        traffic: { kind: "steady", level: 1 },
        events: [ev("cut", `${label(from)} ↛ ${label(to)}`, 2 * MIN, 3 * MIN, { type: "edge", edgeId: inner.id, faults: { cut: true } })],
      };
    },
  },
  {
    id: "slow-disk",
    name: "Slow database disk",
    kind: "failure",
    blurb: "The busiest datastore's disk slows to a quarter of its speed for five minutes.",
    build: (g, r) => {
      const db = busiest(g, r, ["db_primary", "nosql", "db_replica", "search"]);
      if (!db) return { unavailable: "Needs a database." };
      return {
        id: "slow-disk",
        name: "Slow database disk",
        summary: `At 2 minutes ${label(db)} runs 4× slower (a degraded disk) for 5 minutes, so it also handles a quarter of the load.`,
        durationSec: 10 * MIN,
        traffic: { kind: "steady", level: 1 },
        events: [ev("disk", `${label(db)} 4× slower`, 2 * MIN, 5 * MIN, { type: "node", nodeId: db.id, faults: { slowdown: 4 } })],
      };
    },
  },
  {
    id: "frozen-scaling",
    name: "Surge with autoscaling down",
    kind: "failure",
    blurb: "The cloud control plane fails during a 3× surge: no new instances can start.",
    build: (g) => {
      const pools = g.nodes.filter((n) => (n.kind === "app" || n.kind === "worker") && n.config.autoscale);
      if (!pools.length) return { unavailable: "Needs an autoscaled App Server or Worker Pool." };
      return {
        id: "frozen-scaling",
        name: "Surge with autoscaling down",
        summary: `The cloud's control plane fails, so ${pools.map(label).join(", ")} cannot add instances, while traffic climbs to 3× over five minutes and holds.`,
        durationSec: 15 * MIN,
        traffic: { kind: "ramp", from: 1, to: 3, upSec: 5 * MIN, holdSec: 5 * MIN },
        events: [ev("freeze", "Autoscaling unavailable", 0, 15 * MIN, { type: "freeze" })],
      };
    },
  },
];

/** Every template built for this design (or the reason it does not apply). */
export function scenariosFor(graph: SimGraph) {
  const g = withoutChaos(graph);
  const r = simulate(g);
  return SCENARIOS.map((t) => ({ template: t, built: t.build(g, r) }));
}
