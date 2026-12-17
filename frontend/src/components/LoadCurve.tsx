"use client";
import { useId, useState } from "react";
import { BREAK_P99_MS, BREAK_SUCCESS, fmtMultiple, type CurvePoint } from "@/engine/analysis";
import { fmtMs, fmtPct, fmtRps } from "@/lib/format";

const W = 300;
const H = 92;
const PAD = { l: 38, r: 8, t: 8, b: 6 };
const AXIS_H = 18;

interface Props {
  curve: CurvePoint[];
  breaksAt: number | null;
  stale?: boolean;
}

/** Round up to 1, 2 or 5 × 10^n. */
function niceMax(v: number) {
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 5, 10].map((m) => m * p).find((m) => m >= v) ?? v;
}

/**
 * How the design behaves as traffic grows: two small charts on one shared
 * traffic axis (success and p99 have different units, so never one chart
 * with two y-scales). Dashed lines mark today and where it breaks.
 */
export function LoadCurve({ curve, breaksAt, stale }: Props) {
  const [hover, setHover] = useState<number | null>(null);
  const clip = useId();
  if (curve.length < 2) return null;

  const xMax = curve.at(-1)!.multiplier;
  const x = (m: number) => PAD.l + ((m - 0) / xMax) * (W - PAD.l - PAD.r);
  const inner = H - PAD.t - PAD.b;
  const p99Max = niceMax(Math.min(Math.max(BREAK_P99_MS * 1.2, ...curve.map((p) => p.p99Ms)), 10_000));
  const ySucc = (s: number) => PAD.t + (1 - s) * inner;
  const yP99 = (ms: number) => PAD.t + (1 - Math.min(ms, p99Max) / p99Max) * inner;
  const today = curve.reduce((a, p) => (Math.abs(p.multiplier - 1) < Math.abs(a.multiplier - 1) ? p : a));
  const todayRps = today.rps / today.multiplier;
  const shown = hover !== null ? curve[hover] : null;

  const line = (f: (p: CurvePoint) => number) => curve.map((p, i) => `${i ? "L" : "M"}${x(p.multiplier).toFixed(1)},${f(p).toFixed(1)}`).join("");
  const area = (f: (p: CurvePoint) => number) => `${line(f)}L${x(xMax)},${PAD.t + inner}L${x(curve[0].multiplier)},${PAD.t + inner}Z`;

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const m = (((e.clientX - r.left) / r.width) * W - PAD.l) / (W - PAD.l - PAD.r) * xMax;
    let best = 0;
    curve.forEach((p, i) => Math.abs(p.multiplier - m) < Math.abs(curve[best].multiplier - m) && (best = i));
    setHover(best);
  };

  const markers = (
    <>
      <line className="chart__ref" x1={x(1)} x2={x(1)} y1={PAD.t} y2={PAD.t + inner} />
      {breaksAt !== null && breaksAt <= xMax && (
        <line className="chart__ref chart__ref--break" x1={x(breaksAt)} x2={x(breaksAt)} y1={PAD.t} y2={PAD.t + inner} />
      )}
      {shown && <line className="chart__cross" x1={x(shown.multiplier)} x2={x(shown.multiplier)} y1={PAD.t} y2={PAD.t + inner} />}
    </>
  );

  const panel = (title: string, f: (p: CurvePoint) => number, ticks: [number, string][], limit: [number, string]) => (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="chart__plot"
      role="img"
      aria-label={`${title} from ${fmtMultiple(curve[0].multiplier)} to ${fmtMultiple(xMax)} today's traffic`}
      onPointerMove={onMove}
      onPointerLeave={() => setHover(null)}
    >
      <defs>
        <clipPath id={`${clip}-${title.length}`}>
          <rect x={PAD.l} y={PAD.t - 1} width={W - PAD.l - PAD.r} height={inner + 2} />
        </clipPath>
      </defs>
      {ticks.map(([v, t]) => (
        <g key={t}>
          <line className="chart__grid" x1={PAD.l} x2={W - PAD.r} y1={v} y2={v} />
          <text className="chart__tick" x={PAD.l - 6} y={v + 3.5} textAnchor="end">
            {t}
          </text>
        </g>
      ))}
      <line className="chart__limit" x1={PAD.l} x2={W - PAD.r} y1={limit[0]} y2={limit[0]} />
      <text className="chart__limit-label" x={W - PAD.r - 2} y={limit[0] - 4} textAnchor="end">
        {limit[1]}
      </text>
      {markers}
      <g clipPath={`url(#${clip}-${title.length})`}>
        <path className="chart__area" d={area(f)} />
        <path className="chart__line" d={line(f)} />
      </g>
      {shown && <circle className="chart__dot" cx={x(shown.multiplier)} cy={f(shown)} r={4} />}
    </svg>
  );

  const pt = shown ?? today;
  return (
    <section className={`chart ${stale ? "is-stale" : ""}`} aria-label="How the design scales">
      <div className="chart__head">
        <h3>As traffic grows</h3>
        <p className="chart__readout" aria-live="polite">
          <span>
            {fmtMultiple(pt.multiplier)} ({fmtRps(pt.rps)} req/s)
          </span>
          <span>{fmtPct(pt.successRate, 1)} succeed</span>
          <span>p99 {fmtMs(pt.p99Ms)}</span>
        </p>
      </div>
      <p className="chart__label">Requests that succeed</p>
      {panel(
        "Requests that succeed",
        (p) => ySucc(p.successRate),
        [
          [ySucc(1), "100%"],
          [ySucc(0.5), "50%"],
          [ySucc(0), "0%"],
        ],
        [ySucc(BREAK_SUCCESS), "99%"],
      )}
      <p className="chart__label">Slowest 1% of requests (p99)</p>
      {panel(
        "Slowest 1% of requests",
        (p) => yP99(p.p99Ms),
        [
          [yP99(p99Max), fmtMs(p99Max)],
          [yP99(p99Max / 2), fmtMs(p99Max / 2)],
          [yP99(0), "0"],
        ],
        [yP99(BREAK_P99_MS), "1 s"],
      )}
      <svg viewBox={`0 0 ${W} ${AXIS_H}`} className="chart__axis" aria-hidden="true">
        {[0.5, 1, 2, 3].filter((m) => m <= xMax).map((m) => (
          <text key={m} className="chart__tick" x={x(m)} y={12} textAnchor="middle">
            {m === 1 ? "today" : `${m}×`}
          </text>
        ))}
      </svg>
      <p className="chart__note">
        {breaksAt === null
          ? "Holds beyond 10× today's traffic."
          : breaksAt < 1
            ? `Already past its limit: it copes with ${fmtMultiple(breaksAt)} today's traffic (${fmtRps(breaksAt * todayRps)} req/s).`
            : `Breaks at ${fmtMultiple(breaksAt)} today's traffic, about ${fmtRps(breaksAt * todayRps)} req/s (the red dashed line).`}
      </p>
      <details className="chart__table">
        <summary>Show as a table</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">Traffic</th>
              <th scope="col">Succeed</th>
              <th scope="col">p50</th>
              <th scope="col">p99</th>
            </tr>
          </thead>
          <tbody>
            {curve
              .filter((_, i) => i % 4 === 0 || i === curve.length - 1)
              .map((p) => (
                <tr key={p.multiplier}>
                  <td>
                    {fmtMultiple(p.multiplier)} <span className="dim">({fmtRps(p.rps)})</span>
                  </td>
                  <td>{fmtPct(p.successRate, 1)}</td>
                  <td>{fmtMs(p.p50Ms)}</td>
                  <td>{fmtMs(p.p99Ms)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}
