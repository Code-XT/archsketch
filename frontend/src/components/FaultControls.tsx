"use client";
import { useId } from "react";
import { CATEGORY_LABEL, EDGE_FAULTS, faultsFor, fmtFault, type FaultCategory, type FaultDef } from "@/engine/faults";
import { SPIKE_MULTIPLIER } from "@/engine/simulate";
import type { EdgeFaults, NodeFaults } from "@/engine/types";
import type { ArchData, ArchNode } from "@/lib/graph";

type Values = Record<string, number | boolean | undefined>;

/** One fault: a switch, and a slider for its strength while it is on. */
function FaultRow({ def, value, onChange }: { def: FaultDef; value: number | boolean | undefined; onChange: (v: number | boolean | undefined) => void }) {
  const id = useId();
  const on = value !== undefined && value !== false;
  return (
    <li className={`fault ${on ? "is-on" : ""}`}>
      <label className="fault__switch" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          role="switch"
          checked={on}
          onChange={(e) => onChange(e.target.checked ? (def.type === "bool" ? true : def.initial) : undefined)}
        />
        <span className="fault__label">{def.label}</span>
        {on && def.type === "number" && <span className="fault__value">{fmtFault(def, value as number)}</span>}
      </label>
      {on && def.type === "number" && (
        <input
          type="range"
          className="fault__slider"
          aria-label={`${def.label} strength`}
          min={def.min}
          max={def.max}
          step={def.step}
          value={value as number}
          onChange={(e) => onChange(Number(e.target.value))}
        />
      )}
      {on && <p className="fault__help">{def.help}</p>}
    </li>
  );
}

function FaultGroups({ defs, values, onChange }: { defs: FaultDef[]; values: Values; onChange: (key: string, v: number | boolean | undefined) => void }) {
  const cats = [...new Set(defs.map((d) => d.category))] as FaultCategory[];
  return (
    <>
      {cats.map((cat) => (
        <div key={cat} className="fault-group">
          <h4 className="fault-group__title">{CATEGORY_LABEL[cat]}</h4>
          <ul className="faults">
            {defs
              .filter((d) => d.category === cat)
              .map((d) => (
                <FaultRow key={`${d.category}-${d.key}`} def={d} value={values[d.key]} onChange={(v) => onChange(d.key, v)} />
              ))}
          </ul>
        </div>
      ))}
    </>
  );
}

function setKey<T extends object>(faults: T | undefined, key: string, v: number | boolean | undefined): T | undefined {
  const next = { ...faults } as Record<string, unknown>;
  if (v === undefined) delete next[key];
  else next[key] = v;
  return Object.keys(next).length ? (next as T) : undefined;
}

/** Chaos for a component: take it down, spike it, or degrade it in a specific way. */
export function NodeFaultControls({ node, onChange }: { node: ArchNode; onChange: (id: string, patch: Partial<ArchData>) => void }) {
  const { down, spike, kind, faults } = node.data;
  const defs = faultsFor(kind);
  return (
    <section className="chaos" aria-label="Break it">
      <h3>Break it</h3>
      <div className="chaos__buttons">
        <button
          type="button"
          className={`btn btn--sm ${down ? "btn--primary" : "btn--danger"}`}
          aria-pressed={Boolean(down)}
          onClick={() => onChange(node.id, { down: !down })}
        >
          {down ? "Restore component" : "Simulate outage"}
        </button>
        {kind === "client" && (
          <button
            type="button"
            className="btn btn--sm btn--warn"
            aria-pressed={Boolean(spike)}
            onClick={() => onChange(node.id, { spike: !spike })}
          >
            {spike ? "End traffic spike" : `Spike traffic ${SPIKE_MULTIPLIER}×`}
          </button>
        )}
      </div>
      <p className="chaos__hint">
        {down
          ? "This component is offline. Watch whether load balancers, replicas or queues route around it."
          : defs.length
            ? "Or degrade it instead of killing it: real outages are usually partial."
            : "Kill it to see what cascades downstream and upstream."}
      </p>
      {defs.length > 0 && !down && (
        <FaultGroups
          defs={defs}
          values={(faults ?? {}) as Values}
          onChange={(key, v) => onChange(node.id, { faults: setKey<NodeFaults>(faults, key, v) })}
        />
      )}
    </section>
  );
}

/** Network chaos for one connection. */
export function EdgeFaultControls({ faults, onChange }: { faults: EdgeFaults | undefined; onChange: (f: EdgeFaults | undefined) => void }) {
  return (
    <section className="chaos" aria-label="Break this connection">
      <h3>Break it</h3>
      <FaultGroups defs={EDGE_FAULTS} values={(faults ?? {}) as Values} onChange={(key, v) => onChange(setKey<EdgeFaults>(faults, key, v))} />
    </section>
  );
}
