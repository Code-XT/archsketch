"use client";
import { LATENCY_AMBER_MS, LATENCY_GREEN_MS } from "@/engine/simulate";
import type { SimResult } from "@/engine/types";
import { fmtMs, fmtPct, fmtRps, fmtUsd } from "@/lib/format";
import { CostBar } from "./CostBreakdown";

function tone(ms: number) {
  return ms > LATENCY_AMBER_MS ? "bad" : ms > LATENCY_GREEN_MS ? "warn" : "ok";
}

function Metric({ label, value, tone, sub }: { label: string; value: string; tone?: string; sub?: string }) {
  return (
    <div className={`metric ${tone ? `metric--${tone}` : ""}`}>
      <span className="metric__label">{label}</span>
      <span className="metric__value">{value}</span>
      {sub && <span className="metric__sub">{sub}</span>}
    </div>
  );
}

export function SummaryBar({
  result,
  labelOf,
  onSelect,
}: {
  result: SimResult;
  labelOf: (id: string) => string;
  onSelect: (id: string) => void;
}) {
  const s = result.summary;
  const bottleneck = s.bottleneckId ? result.nodes[s.bottleneckId] : null;
  const showBottleneck = bottleneck && (bottleneck.status === "hot" || bottleneck.status === "overloaded");
  return (
    <footer className="summary" aria-label="Simulation summary">
      <Metric label="Offered load" value={`${fmtRps(s.offeredRps)} rps`} />
      <Metric
        label="Success rate"
        value={fmtPct(s.successRate, 2)}
        tone={s.successRate < 0.99 ? "bad" : s.successRate < 0.999 ? "warn" : "ok"}
        sub={s.failedRps > 0.5 ? `${fmtRps(s.failedRps)} rps failing` : undefined}
      />
      <Metric label="p50 latency" value={fmtMs(s.p50Ms)} tone={tone(s.p50Ms)} />
      <Metric label="p99 latency" value={fmtMs(s.p99Ms)} tone={tone(s.p99Ms)} />
      {s.throttledRps > 0.5 && <Metric label="Rate-limited" value={`${fmtRps(s.throttledRps)} rps`} tone="warn" />}
      {s.asyncLostRps > 0.01 && <Metric label="Messages lost" value={`${fmtRps(s.asyncLostRps)}/s`} tone="bad" />}
      <div className="metric metric--bottleneck">
        <span className="metric__label">Bottleneck</span>
        {showBottleneck ? (
          <button type="button" className="metric__link" onClick={() => onSelect(bottleneck.id)}>
            {bottleneck.queue && bottleneck.queue.growthRps > 0.5
              ? `${labelOf(bottleneck.id)} backlog growing`
              : `${labelOf(bottleneck.id)} at ${fmtPct(Math.min(bottleneck.demand, 9.99), 0)}`}
          </button>
        ) : (
          <span className="metric__value metric__value--quiet">None under this load</span>
        )}
      </div>
      <div className="metric metric--cost">
        <span className="metric__label">Monthly cost</span>
        <span className="metric__value">{fmtUsd(result.cost.total)}</span>
        <CostBar cost={result.cost} />
      </div>
    </footer>
  );
}
