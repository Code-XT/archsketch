"use client";
import { fmtMultiple, type FixPreview, type Headroom, type Insight } from "@/engine/analysis";
import { LATENCY_AMBER_MS, LATENCY_GREEN_MS } from "@/engine/simulate";
import type { PatchOp } from "@/engine/patch";
import type { SimResult } from "@/engine/types";
import { fmtMs, fmtPct, fmtRps, fmtUsd } from "@/lib/format";

const latencyTone = (ms: number) => (ms > LATENCY_AMBER_MS ? "bad" : ms > LATENCY_GREEN_MS ? "warn" : "ok");

/** "success 92% → 100%, p99 410 → 60 ms, +$120/mo": only the parts that change. */
export function effectText(p: FixPreview): string {
  const parts: string[] = [];
  if (Math.abs(p.successAfter - p.successBefore) >= 0.0005)
    parts.push(`success ${fmtPct(p.successBefore, 1)} → ${fmtPct(p.successAfter, 1)}`);
  if (Math.abs(p.p99After - p.p99Before) >= Math.max(1, p.p99Before * 0.05)) parts.push(`p99 ${fmtMs(p.p99Before)} → ${fmtMs(p.p99After)}`);
  const dc = p.costAfter - p.costBefore;
  if (Math.abs(dc) >= 1) parts.push(`${dc > 0 ? "+" : "−"}${fmtUsd(Math.abs(dc))}/mo`);
  return parts.length ? parts.join(", ") : "no change under today's traffic; protects against failures";
}

function Cell({ label, value, tone, sub }: { label: string; value: string; tone?: string; sub?: string }) {
  return (
    <div className={`tb-cell ${tone ? `tb-cell--${tone}` : ""}`}>
      <span className="tb-cell__label">{label}</span>
      <span className="tb-cell__value">{value}</span>
      {sub && <span className="tb-cell__sub">{sub}</span>}
    </div>
  );
}

/** Headroom gauge: today's load against where the design breaks, on a 0–3× scale. */
function HeadroomGauge({ room, stale, labelOf }: { room: Headroom | null; stale: boolean; labelOf: (id: string) => string }) {
  if (!room || room.todayRps <= 0) return null;
  const b = room.breaksAt;
  const tone = room.anyLoad ? "bad" : b === null || b >= 2 ? "ok" : b >= 1.3 ? "warn" : "bad";
  const scale = 3;
  const fill = b === null ? 1 : Math.min(b, scale) / scale;
  return (
    <div className={`headroom headroom--${tone} ${stale ? "is-stale" : ""}`}>
      <span className="tb-cell__label">Headroom</span>
      <span className="headroom__value">{room.anyLoad ? "None" : b === null ? "over 10×" : fmtMultiple(b)}</span>
      <span className="headroom__track" aria-hidden="true">
        <span className="headroom__fill" style={{ width: `${room.anyLoad ? 0 : fill * 100}%` }} />
        <span className="headroom__today" style={{ left: `${100 / scale}%` }} />
      </span>
      <span className="tb-cell__sub">
        {room.anyLoad
          ? "fails at any traffic level: an outage or fault, not load"
          : b === null
          ? "of today's traffic before it breaks"
          : b < 1
            ? `over its limit: copes with ${fmtRps(b * room.todayRps)} req/s`
            : `breaks near ${fmtRps(b * room.todayRps)} req/s${room.limitId ? `, at ${labelOf(room.limitId)}` : ""}`}
      </span>
    </div>
  );
}

export function InsightBar({
  result,
  insight,
  room,
  stale,
  labelOf,
  onApply,
  onShow,
  onHighlight,
}: {
  result: SimResult;
  insight: Insight;
  room: Headroom | null;
  stale: boolean;
  labelOf: (id: string) => string;
  onApply: (ops: PatchOp[]) => void;
  onShow: (ids: string[]) => void;
  onHighlight: (ids: string[] | null) => void;
}) {
  const s = result.summary;
  const next = insight.next;
  return (
    <footer className="titleblock" aria-label="Simulation summary">
      <div className={`insight insight--${insight.tone}`}>
        <p className="insight__headline" aria-live="polite">
          <span className="insight__signal" aria-hidden="true" />
          {insight.headline}
        </p>
        {next && (
          <div
            className="insight__next"
            onPointerEnter={() => onHighlight(next.finding.nodeIds)}
            onPointerLeave={() => onHighlight(null)}
          >
            <span className="insight__next-label">Next step</span>
            <span className="insight__next-text">
              {next.finding.fix!.label}
              <span className="insight__effect"> ({effectText(next.preview)})</span>
            </span>
            <button type="button" className="btn btn--sm btn--primary" onClick={() => onApply(next.finding.fix!.ops)}>
              Apply
            </button>
            {next.finding.nodeIds.length > 0 && (
              <button type="button" className="btn btn--sm btn--ghost" onClick={() => onShow(next.finding.nodeIds)}>
                Show
              </button>
            )}
          </div>
        )}
      </div>
      <HeadroomGauge room={room} stale={stale} labelOf={labelOf} />
      <div className="tb-cells">
        <Cell label="Load" value={`${fmtRps(s.offeredRps)}`} sub="req/s" />
        <Cell
          label="Success rate"
          value={fmtPct(s.successRate, s.successRate < 1 && s.successRate > 0.999 ? 2 : 1)}
          tone={s.successRate < 0.99 ? "bad" : s.successRate < 0.999 ? "warn" : "ok"}
          sub={s.failedRps > 0.5 ? `${fmtRps(s.failedRps)}/s fail` : undefined}
        />
        <Cell label="p50" value={fmtMs(s.p50Ms)} tone={latencyTone(s.p50Ms)} />
        <Cell label="p99" value={fmtMs(s.p99Ms)} tone={latencyTone(s.p99Ms)} />
        {s.throttledRps > 0.5 && <Cell label="Rate-limited" value={fmtRps(s.throttledRps)} sub="req/s" tone="warn" />}
        {s.asyncLostRps > 0.01 && <Cell label="Lost" value={fmtRps(s.asyncLostRps)} sub="msg/s" tone="bad" />}
        <Cell label="Cost" value={fmtUsd(result.cost.total)} sub="per month" />
      </div>
    </footer>
  );
}
