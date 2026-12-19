"use client";
import { useId, useState } from "react";
import type { Scenario } from "@/engine/chaos";
import { DEFAULT_SLO, shortFaults } from "@/engine/faults";
import type { ScenarioTemplate } from "@/engine/scenarios";
import { SPIKE_MULTIPLIER } from "@/engine/simulate";
import type { GlobalChaos, SimGraph, Slo } from "@/engine/types";
import { fmtMs, fmtPct } from "@/lib/format";
import type { BlastReport } from "@/lib/useChaosRunner";

const AVAILABILITY = [0.99, 0.995, 0.999, 0.9995, 0.9999];
/** 0.9995 → "99.95%": as many decimals as the target has. */
export const fmtSlo = (a: number) => `${+(a * 100).toFixed(3)}%`;
const TRAFFIC_STOPS = [1, 2, 5, 10];

export interface ActiveFault {
  key: string;
  target: string;
  what: string;
  nodeId?: string;
  edgeId?: string;
  clear: () => void;
}

/** Everything broken on purpose right now, in plain words. */
export function activeFaults(
  g: SimGraph,
  label: (id: string) => string,
  clearNode: (id: string) => void,
  clearEdge: (id: string) => void,
  setChaos: (c: GlobalChaos | undefined) => void,
): ActiveFault[] {
  const out: ActiveFault[] = [];
  const c = g.chaos;
  if (c?.trafficMultiplier)
    out.push({ key: "traffic", target: "All traffic", what: `${+c.trafficMultiplier.toFixed(2)}× today's load`, clear: () => setChaos({ ...c, trafficMultiplier: undefined }) });
  if (c?.scalingFrozen) out.push({ key: "frozen", target: "Autoscaling", what: "frozen", clear: () => setChaos({ ...c, scalingFrozen: undefined }) });
  for (const n of g.nodes) {
    const parts = [...(n.down ? ["offline"] : []), ...(n.spike ? [`${SPIKE_MULTIPLIER}× spike`] : []), ...shortFaults(n.faults)];
    if (parts.length) out.push({ key: n.id, target: n.label, what: parts.join(", "), nodeId: n.id, clear: () => clearNode(n.id) });
  }
  for (const e of g.edges)
    if (e.faults)
      out.push({ key: e.id, target: `${label(e.source)} → ${label(e.target)}`, what: shortFaults(e.faults).join(", "), edgeId: e.id, clear: () => clearEdge(e.id) });
  return out;
}

function Switch({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string }) {
  const id = useId();
  return (
    <div className="lab-row">
      <label className="fault__switch" htmlFor={id}>
        <input id={id} type="checkbox" role="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span className="fault__label">{label}</span>
      </label>
      {hint && <p className="fault__help">{hint}</p>}
    </div>
  );
}

export function ChaosPanel(props: {
  graph: SimGraph;
  label: (id: string) => string;
  active: ActiveFault[];
  flashSale: boolean;
  retrying: boolean;
  hasClients: boolean;
  onChaos: (c: GlobalChaos | undefined) => void;
  onFlashSale: () => void;
  onRetries: (on: boolean) => void;
  onZone: () => void;
  onFlushCaches: () => void;
  onRestoreAll: () => void;
  onSelect: (f: ActiveFault) => void;
  onHighlight: (ids: string[] | null) => void;
  onSlo: (s: Slo) => void;
  scenarios: { template: ScenarioTemplate; built: Scenario | { unavailable: string } }[];
  onRun: (s: Scenario) => void;
  runningScenario: boolean;
  blast: BlastReport | null;
  blastStale: boolean;
  blastBusy: boolean;
  onBlast: () => void;
  onSelectNode: (id: string) => void;
}) {
  const { graph, active } = props;
  const chaos = graph.chaos ?? {};
  const slo = graph.slo ?? DEFAULT_SLO;
  const traffic = chaos.trafficMultiplier ?? 1;
  const [tab, setTab] = useState<"load" | "failure">("failure");
  const sloId = useId();
  const p99Id = useId();

  return (
    <section className="lab" aria-label="Chaos lab">
      <div className="lab__head">
        <h2 className="sidebar__title">Chaos lab</h2>
        {active.length > 0 && (
          <button type="button" className="btn btn--sm btn--primary" onClick={props.onRestoreAll}>
            Restore everything
          </button>
        )}
      </div>
      <p className="palette__hint">Break the design on purpose. Changes here apply live; select a component or connection for its own faults.</p>

      <div className="lab__section">
        <h3 className="palette__heading">Global events</h3>
        <div className="lab-row">
          <label className="lab__traffic" htmlFor={`${sloId}-traffic`}>
            <span className="fault__label">Traffic</span>
            <span className="fault__value">{+traffic.toFixed(2)}× today</span>
          </label>
          <input
            id={`${sloId}-traffic`}
            type="range"
            className="fault__slider"
            min={-1}
            max={1}
            step={0.01}
            // Log scale: 0.1× … 10×, with 1× in the middle.
            value={Math.log10(traffic)}
            onChange={(e) => {
              const v = 10 ** Number(e.target.value);
              props.onChaos({ ...chaos, trafficMultiplier: Math.abs(v - 1) < 0.03 ? undefined : +v.toFixed(2) });
            }}
            disabled={!props.hasClients}
          />
          <div className="lab__stops">
            {TRAFFIC_STOPS.map((m) => (
              <button
                key={m}
                type="button"
                className="chip"
                aria-pressed={Math.abs(traffic - m) < 0.01}
                disabled={!props.hasClients}
                onClick={() => props.onChaos({ ...chaos, trafficMultiplier: m === 1 ? undefined : m })}
              >
                {m}×
              </button>
            ))}
          </div>
        </div>
        <Switch
          label={`Flash sale (${SPIKE_MULTIPLIER}× on every client)`}
          checked={props.flashSale}
          onChange={props.onFlashSale}
        />
        <Switch
          label="Clients retry failures ×3"
          checked={props.retrying}
          onChange={props.onRetries}
          hint={props.retrying ? "Every failed request is sent again up to three times: watch failures feed on themselves." : undefined}
        />
        <Switch
          label="Autoscaling unavailable"
          checked={Boolean(chaos.scalingFrozen)}
          onChange={(v) => props.onChaos({ ...chaos, scalingFrozen: v || undefined })}
          hint={chaos.scalingFrozen ? "The cloud control plane is down: pools stay at their current size." : undefined}
        />
        <div className="lab__actions">
          <button type="button" className="btn btn--sm btn--danger" onClick={props.onZone}>
            Lose an availability zone
          </button>
          <button type="button" className="btn btn--sm btn--danger" onClick={props.onFlushCaches}>
            Flush every cache
          </button>
        </div>
      </div>

      <div className="lab__section">
        <h3 className="palette__heading">Broken right now</h3>
        {active.length === 0 ? (
          <p className="designs__empty">Nothing. Everything runs as designed.</p>
        ) : (
          <ul className="lab-list">
            {active.map((f) => (
              <li key={f.key} className="lab-item" onPointerEnter={() => f.nodeId && props.onHighlight([f.nodeId])} onPointerLeave={() => props.onHighlight(null)}>
                <button type="button" className="lab-item__main" onClick={() => props.onSelect(f)}>
                  <span className="lab-item__target">{f.target}</span>
                  <span className="lab-item__what">{f.what}</span>
                </button>
                <button type="button" className="icon-btn" aria-label={`Restore ${f.target}`} title="Restore" onClick={f.clear}>
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="lab__section">
        <h3 className="palette__heading">Game days and load tests</h3>
        <p className="palette__hint">Faults and traffic over simulated time, graded against your target. Runs on a clean copy of the design.</p>
        <div className="slo">
          <label htmlFor={sloId}>
            <span>Requests that must succeed</span>
            <select
              id={sloId}
              value={slo.availability}
              onChange={(e) => props.onSlo({ ...slo, availability: Number(e.target.value) })}
            >
              {AVAILABILITY.map((a) => (
                <option key={a} value={a}>
                  {fmtSlo(a)}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor={p99Id}>
            <span>Slowest 1% under (ms)</span>
            <input
              id={p99Id}
              type="number"
              min={10}
              max={60000}
              step={10}
              value={slo.p99Ms}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 10) props.onSlo({ ...slo, p99Ms: Math.min(60000, v) });
              }}
            />
          </label>
        </div>
        <div className="seg" role="tablist" aria-label="Scenario type">
          <button type="button" role="tab" aria-selected={tab === "failure"} onClick={() => setTab("failure")}>
            Failures
          </button>
          <button type="button" role="tab" aria-selected={tab === "load"} onClick={() => setTab("load")}>
            Load tests
          </button>
        </div>
        <ul className="lab-list" role="tabpanel">
          {props.scenarios
            .filter((s) => s.template.kind === tab)
            .map(({ template, built }) => {
              const unavailable = "unavailable" in built ? built.unavailable : null;
              return (
                <li key={template.id} className={`scenario ${unavailable ? "is-unavailable" : ""}`}>
                  <div className="scenario__text">
                    <span className="lab-item__target">{template.name}</span>
                    <span className="lab-item__what">{unavailable ?? template.blurb}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={Boolean(unavailable) || props.runningScenario}
                    aria-label={`Run ${template.name}`}
                    onClick={() => !unavailable && props.onRun(built as Scenario)}
                  >
                    Run
                  </button>
                </li>
              );
            })}
        </ul>
      </div>

      <div className="lab__section">
        <h3 className="palette__heading">Blast radius</h3>
        <p className="palette__hint">Take each component down in turn and rank how much traffic it costs.</p>
        <button type="button" className="btn btn--sm" onClick={props.onBlast} disabled={props.blastBusy}>
          {props.blastBusy ? "Breaking each component…" : props.blast ? "Run again" : "Break each component"}
        </button>
        {props.blast && (
          <div className={props.blastStale ? "is-stale" : undefined}>
            {props.blastStale && <p className="palette__hint">The design changed since this sweep.</p>}
            <BlastList report={props.blast} label={props.label} slo={slo} onHighlight={props.onHighlight} onSelect={props.onSelectNode} />
          </div>
        )}
      </div>
    </section>
  );
}

function BlastList({
  report,
  label,
  slo,
  onHighlight,
  onSelect,
}: {
  report: BlastReport;
  label: (id: string) => string;
  slo: Slo;
  onHighlight: (ids: string[] | null) => void;
  onSelect: (id: string) => void;
}) {
  const rows = [{ ...report.zone, name: "A whole availability zone" }, ...report.blasts.map((b) => ({ ...b, name: label(b.nodeId) }))];
  const safe = report.blasts.filter((b) => b.withinSlo).length;
  return (
    <>
      <p className="blast__summary">
        {safe === report.blasts.length
          ? "No single component takes the design out of its SLO."
          : `${report.blasts.length - safe} of ${report.blasts.length} components break the SLO when they fail.`}
      </p>
      <ol className="blast">
        {rows.map((b) => (
          <li
            key={b.nodeId}
            className={`blast__row ${b.withinSlo ? "is-ok" : "is-bad"}`}
            onPointerEnter={() => b.nodeId !== "zone" && onHighlight([b.nodeId])}
            onPointerLeave={() => onHighlight(null)}
          >
            <button type="button" className="lab-item__main" disabled={b.nodeId === "zone"} onClick={() => onSelect(b.nodeId)}>
              <span className="blast__name">{b.name}</span>
              <span className="blast__bar" aria-hidden="true">
                <span style={{ width: `${Math.max(b.successLoss > 0 ? 2 : 0, b.successLoss * 100)}%` }} />
              </span>
              <span className="blast__value">
                {b.successLoss >= 0.0005 ? `−${fmtPct(b.successLoss, b.successLoss < 0.1 ? 1 : 0)}` : "no loss"}
                {b.p99Ms > slo.p99Ms && b.successLoss < 0.999 ? `, p99 ${fmtMs(b.p99Ms)}` : ""}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </>
  );
}
