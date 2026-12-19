"use client";
import type { EdgeFaults, EdgeMetrics } from "@/engine/types";
import { fmtMs, fmtRps } from "@/lib/format";
import { EdgeFaultControls } from "./FaultControls";

const BAND_TEXT = {
  idle: "No traffic",
  green: "Fast (under 50 ms downstream)",
  amber: "Slowing (50–250 ms or a busy target)",
  red: "Slow or failing",
} as const;

/** A selected connection: what flows over it, and network faults to inject. */
export function EdgeInspector({
  from,
  to,
  metrics,
  faults,
  onFaults,
  onDelete,
}: {
  from: string;
  to: string;
  metrics: EdgeMetrics | undefined;
  faults: EdgeFaults | undefined;
  onFaults: (f: EdgeFaults | undefined) => void;
  onDelete: () => void;
}) {
  return (
    <div className="inspector">
      <header className="inspector__head">
        <div>
          <h2 className="inspector__edge-title">
            {from} <span aria-hidden="true">→</span>
            <span className="sr-only">to</span> {to}
          </h2>
          <p className="inspector__kind">Connection</p>
        </div>
      </header>
      {metrics && (
        <section className="inspector__section" aria-label="Live traffic">
          <h3>Live traffic</h3>
          <dl className="stats">
            <div className="stat">
              <dt>Requests</dt>
              <dd>{fmtRps(metrics.rps)} rps</dd>
            </div>
            <div className="stat">
              <dt>Time downstream</dt>
              <dd>{fmtMs(metrics.latencyMs)}</dd>
            </div>
            <div className="stat">
              <dt>State</dt>
              <dd>{BAND_TEXT[metrics.band]}</dd>
            </div>
            {metrics.async && (
              <div className="stat">
                <dt>Kind</dt>
                <dd>Asynchronous (pulled or replicated)</dd>
              </div>
            )}
          </dl>
        </section>
      )}
      <EdgeFaultControls faults={faults} onChange={onFaults} />
      <button type="button" className="btn btn--ghost btn--danger" onClick={onDelete}>
        Remove connection
      </button>
    </div>
  );
}
