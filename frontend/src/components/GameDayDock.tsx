"use client";
import { useEffect, useId, useRef, useState } from "react";
import type { ScenarioRun, Tick } from "@/engine/chaos";
import { fmtMs, fmtPct, fmtRps } from "@/lib/format";
import { fmtSlo } from "./ChaosPanel";

const STRIP = 62;
const HEAD = 14;
const PAD = { l: 46, r: 12 };
const BAND_H = 16;

export const fmtClock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;

function niceMax(v: number) {
  const p = 10 ** Math.floor(Math.log10(Math.max(v, 1e-9)));
  return [1, 2, 5, 10].map((m) => m * p).find((m) => m >= v) ?? v;
}

/** Plain-language verdict lines. */
function verdictLines(run: ScenarioRun): string[] {
  const v = run.verdict;
  const out: string[] = [];
  out.push(
    `${fmtPct(v.availability, v.availability > 0.999 ? 3 : 2)} of requests succeeded (target ${fmtSlo(v.slo.availability)}), using ${fmtBurn(v.availabilityBurn)} of the error budget.`,
  );
  if (v.latencyBurn > 0.05)
    out.push(`${fmtPct(1 - v.fastShare, 2)} of requests took longer than ${fmtMs(v.slo.p99Ms)} (allowed: 1%).`);
  if (v.firstBreach) {
    const isLoad = run.scenario.events.length === 0;
    out.push(
      isLoad
        ? `First broke its SLO at ${+v.firstBreach.multiplier.toFixed(2)}× traffic (${fmtRps(v.firstBreach.rps)} req/s), ${fmtClock(v.firstBreach.t)} in.`
        : `Out of SLO for ${fmtClock(v.secondsOutOfSlo)} in total, starting at ${fmtClock(v.firstBreach.t)}.`,
    );
    if (run.scenario.events.length) {
      const faultEnd = Math.max(...run.scenario.events.map((e) => e.atSec + e.durationSec + (e.recoverSec ?? 0)));
      const lastBreach = Math.max(...run.ticks.filter((k) => !k.inSlo).map((k) => k.t));
      out.push(
        v.recoverySec === null
          ? "Had not recovered by the end of the run."
          : v.recoverySec > 0
            ? `Recovered ${fmtClock(v.recoverySec)} after the fault ended.`
            : lastBreach + run.dtSec < faultEnd
              ? `Back within the SLO at ${fmtClock(lastBreach + run.dtSec)}, while the fault was still active.`
              : "Recovered as soon as the fault ended.",
      );
    }
  } else out.push("Stayed within the SLO the whole time.");
  return out;
}

const fmtBurn = (b: number) => (b < 0.01 ? "none" : b >= 10 ? `${Math.round(b)}×` : `${Math.round(b * 100)}%`);

function Strip({
  W,
  ticks,
  value,
  min = 0,
  max,
  fmt,
  limit,
  index,
  title,
}: {
  W: number;
  ticks: Tick[];
  value: (k: Tick) => number;
  min?: number;
  max: number;
  fmt: (v: number) => string;
  limit?: { v: number; label: string };
  index: number;
  title: string;
}) {
  const T = ticks.at(-1)!.t || 1;
  const x = (t: number) => PAD.l + (t / T) * (W - PAD.l - PAD.r);
  const y = (v: number) => HEAD + 3 + (1 - (Math.min(Math.max(v, min), max) - min) / (max - min)) * (STRIP - HEAD - 7);
  const d = ticks.map((k, i) => `${i ? "L" : "M"}${x(k.t).toFixed(1)},${y(value(k)).toFixed(1)}`).join("");
  const now = ticks[index];
  return (
    <g>
      <text className="chart__tick" x={PAD.l - 6} y={y(max) + 3} textAnchor="end">
        {fmt(max)}
      </text>
      <text className="chart__tick" x={PAD.l - 6} y={y(min) + 3} textAnchor="end">
        {fmt(min)}
      </text>
      <line className="chart__grid" x1={PAD.l} x2={W - PAD.r} y1={y(min)} y2={y(min)} />
      {limit && limit.v <= max && limit.v >= min && (
        <>
          <line className="chart__limit" x1={PAD.l} x2={W - PAD.r} y1={y(limit.v)} y2={y(limit.v)} />
          <text className="chart__limit-label" x={W - PAD.r - 2} y={y(limit.v) - 3} textAnchor="end">
            {limit.label}
          </text>
        </>
      )}
      <path className="chart__line" d={d} />
      <text className="dock__strip-title" x={PAD.l} y={10}>
        {title}
      </text>
      {now && <circle className="chart__dot" cx={x(now.t)} cy={y(value(now))} r={4} />}
    </g>
  );
}

export function GameDayDock({
  run,
  index,
  playing,
  onIndex,
  onPlay,
  onClose,
  onRerun,
}: {
  run: ScenarioRun;
  index: number;
  playing: boolean;
  onIndex: (i: number) => void;
  onPlay: (on: boolean) => void;
  onClose: () => void;
  onRerun: () => void;
}) {
  const { ticks, scenario, verdict } = run;
  const T = ticks.at(-1)!.t || 1;
  const x = (t: number) => PAD.l + (t / T) * (W - PAD.l - PAD.r);
  const svg = useRef<SVGSVGElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // Draw at the real pixel width so text stays at its intended size.
  const [W, setW] = useState(640);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setW(Math.max(320, Math.round(entry.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const titleId = useId();
  const tick = ticks[index];
  const p99Max = niceMax(Math.min(Math.max(verdict.slo.p99Ms * 1.5, ...ticks.map((k) => k.p99Ms)), 30000));
  // Success is plotted from the lowest step that shows both the worst moment and the target.
  const worst = Math.min(verdict.slo.availability, ...ticks.map((k) => k.successRate));
  const successMin = [0.999, 0.99, 0.95, 0.9, 0.5, 0].find((m) => m < worst - 1e-9) ?? 0;
  const trafficMax = niceMax(Math.max(...ticks.map((k) => k.multiplier), 1.2));
  const strips = [
    { key: "traffic", h: STRIP },
    { key: "success", h: STRIP },
    { key: "p99", h: STRIP },
  ];
  const height = BAND_H + strips.length * (STRIP + 6) + 16;

  const scrub = (clientX: number) => {
    const r = svg.current!.getBoundingClientRect();
    const t = ((((clientX - r.left) / r.width) * W - PAD.l) / (W - PAD.l - PAD.r)) * T;
    let best = 0;
    ticks.forEach((k, i) => Math.abs(k.t - t) < Math.abs(ticks[best].t - t) && (best = i));
    onIndex(best);
  };

  // Keyboard: space plays, arrows step.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest("input, textarea, select")) return;
      if (e.key === "ArrowRight") onIndex(Math.min(ticks.length - 1, index + 1));
      else if (e.key === "ArrowLeft") onIndex(Math.max(0, index - 1));
      else if (e.key === " " && !el?.closest("button")) onPlay(!playing);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, playing, ticks.length, onIndex, onPlay]);

  return (
    <section className="dock" aria-labelledby={titleId}>
      <div className="dock__verdict">
        <div className="dock__title-row">
          <span className={`verdict ${verdict.pass ? "verdict--pass" : "verdict--fail"}`}>{verdict.pass ? "Passed" : "Failed"}</span>
          <h2 id={titleId}>{scenario.name}</h2>
        </div>
        <p className="dock__summary">{scenario.summary}</p>
        <ul className="dock__lines">
          {verdictLines(run).map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
        <div className="dock__actions">
          <button type="button" className="btn btn--sm" onClick={onRerun}>
            Run again
          </button>
          <button type="button" className="btn btn--sm btn--primary" onClick={onClose}>
            Back to editing
          </button>
        </div>
      </div>

      <div className="dock__timeline" ref={box}>
        <div className="dock__controls">
          <button type="button" className="btn btn--sm btn--icon" onClick={() => onPlay(!playing)} aria-label={playing ? "Pause replay" : "Play replay"}>
            {playing ? (
              <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
                <rect x="6" y="5" width="4" height="14" rx="1" />
                <rect x="14" y="5" width="4" height="14" rx="1" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
                <path d="M7 5l12 7-12 7z" />
              </svg>
            )}
          </button>
          <span className="dock__clock">
            {fmtClock(tick.t)} / {fmtClock(T)}
          </span>
          <span className="dock__now">
            {+tick.multiplier.toFixed(2)}× traffic, {fmtPct(tick.successRate, tick.successRate > 0.999 ? 2 : 1)} succeed, p99 {fmtMs(tick.p99Ms)}
            {!tick.inSlo && <span className="dock__breach"> outside SLO</span>}
          </span>
        </div>
        <svg
          ref={svg}
          viewBox={`0 0 ${W} ${height}`}
          className="dock__chart"
          role="slider"
          tabIndex={0}
          aria-label="Replay position"
          aria-valuemin={0}
          aria-valuemax={T}
          aria-valuenow={tick.t}
          aria-valuetext={`${fmtClock(tick.t)}: ${fmtPct(tick.successRate, 1)} succeed, p99 ${fmtMs(tick.p99Ms)}`}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            onPlay(false);
            scrub(e.clientX);
          }}
          onPointerMove={(e) => e.buttons === 1 && scrub(e.clientX)}
        >
          {/* Fault windows */}
          {scenario.events.map((ev, i) => {
            const x1 = x(ev.atSec);
            const x2 = x(Math.min(T, ev.atSec + ev.durationSec + (ev.recoverSec ?? 0)));
            return (
              <g key={ev.id}>
                <rect className="dock__event" x={x1} y={0} width={Math.max(2, x2 - x1)} height={height - 16} />
                {i < 3 && (
                  <text className="dock__event-label" x={x1 + 3} y={11 + (i % 2) * 0}>
                    {scenario.events.length > 3 && i === 2 ? `+${scenario.events.length - 2} more` : ev.label}
                  </text>
                )}
              </g>
            );
          })}
          {/* Out-of-SLO moments along the top */}
          {ticks.map((k, i) =>
            !k.inSlo ? <rect key={i} className="dock__breach-mark" x={x(k.t) - 1} y={BAND_H - 4} width={Math.max(2, x(run.dtSec) - x(0))} height={3} /> : null,
          )}
          <g transform={`translate(0, ${BAND_H})`}>
            <Strip W={W} ticks={ticks} value={(k) => k.multiplier} max={trafficMax} fmt={(v) => `${+v.toFixed(1)}×`} index={index} title="Traffic" />
          </g>
          <g transform={`translate(0, ${BAND_H + STRIP + 6})`}>
            <Strip
              W={W}
              ticks={ticks}
              value={(k) => k.successRate}
              min={successMin}
              max={1}
              fmt={(v) => fmtSlo(v)}
              limit={{ v: verdict.slo.availability, label: fmtSlo(verdict.slo.availability) }}
              index={index}
              title="Requests that succeed"
            />
          </g>
          <g transform={`translate(0, ${BAND_H + 2 * (STRIP + 6)})`}>
            <Strip
              W={W}
              ticks={ticks}
              value={(k) => k.p99Ms}
              max={p99Max}
              fmt={(v) => (v === 0 ? "0" : fmtMs(v))}
              limit={{ v: verdict.slo.p99Ms, label: fmtMs(verdict.slo.p99Ms) }}
              index={index}
              title="Slowest 1% (p99)"
            />
          </g>
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <text key={f} className="chart__tick" x={x(f * T)} y={height - 3} textAnchor="middle">
              {fmtClock(f * T)}
            </text>
          ))}
          <line className="dock__playhead" x1={x(tick.t)} x2={x(tick.t)} y1={0} y2={height - 14} />
        </svg>
      </div>
    </section>
  );
}
