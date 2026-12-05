"use client";
import { SPIKE_MULTIPLIER } from "@/engine/simulate";
import type { ArchData, ArchNode } from "@/lib/graph";

export function ChaosControls({
  node,
  onChange,
}: {
  node: ArchNode;
  onChange: (id: string, patch: Partial<ArchData>) => void;
}) {
  const { down, spike, kind } = node.data;
  return (
    <section className="chaos" aria-label="Chaos testing">
      <h3>Chaos testing</h3>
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
          : kind === "client"
            ? `A flash sale multiplies this client's traffic by ${SPIKE_MULTIPLIER}.`
            : "Kill it to see what cascades downstream and upstream."}
      </p>
    </section>
  );
}
