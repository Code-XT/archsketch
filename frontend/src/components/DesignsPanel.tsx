"use client";
import { PRESETS } from "@/engine/presets";
import type { SavedDesign } from "@/lib/designs";

export type CurrentDesign =
  | { kind: "preset"; presetId: string }
  | { kind: "saved"; id: string }
  | { kind: "shared" };

function timeAgo(ts: number, now: number): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

const CopyIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
    <rect x="8" y="8" width="12" height="12" rx="2" />
    <path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" />
  </svg>
);
const TrashIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
    <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />
  </svg>
);

export function DesignsPanel({
  current,
  designs,
  hydrated,
  onOpenPreset,
  onOpenSaved,
  onNew,
  onDuplicate,
  onDelete,
}: {
  current: CurrentDesign;
  designs: SavedDesign[];
  hydrated: boolean;
  onOpenPreset: (id: string) => void;
  onOpenSaved: (id: string) => void;
  onNew: () => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const now = Date.now();
  return (
    <section className="designs" aria-label="Designs">
      <div className="designs__head">
        <h2 className="sidebar__title">Designs</h2>
        <button type="button" className="btn btn--sm" onClick={onNew}>
          New design
        </button>
      </div>

      <h3 className="palette__heading">Presets</h3>
      <ul className="designs__list">
        {PRESETS.map((p) => {
          const active = current.kind === "preset" && current.presetId === p.id;
          return (
            <li key={p.id}>
              <button
                type="button"
                className={`design ${active ? "is-active" : ""}`}
                aria-current={active ? "true" : undefined}
                onClick={() => onOpenPreset(p.id)}
              >
                <span className="design__name">{p.name}</span>
                <span className="design__meta">{p.tagline}</span>
              </button>
            </li>
          );
        })}
      </ul>

      <h3 className="palette__heading">My designs</h3>
      {hydrated && designs.length === 0 ? (
        <p className="designs__empty">Nothing saved yet. Start a new design, or change a preset and save it as your own.</p>
      ) : (
        <ul className="designs__list">
          {designs.map((d) => {
            const active = current.kind === "saved" && current.id === d.id;
            return (
              <li key={d.id} className="design-row">
                <button
                  type="button"
                  className={`design ${active ? "is-active" : ""}`}
                  aria-current={active ? "true" : undefined}
                  onClick={() => onOpenSaved(d.id)}
                >
                  <span className="design__name">{d.name}</span>
                  <span className="design__meta">
                    {d.graph.nodes.length} {d.graph.nodes.length === 1 ? "component" : "components"}, {timeAgo(d.updatedAt, now)}
                  </span>
                </button>
                <span className="design-row__actions">
                  <button type="button" className="icon-btn" aria-label={`Duplicate ${d.name}`} title="Duplicate" onClick={() => onDuplicate(d.id)}>
                    <CopyIcon />
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn--danger"
                    aria-label={`Delete ${d.name}`}
                    title="Delete"
                    onClick={() => onDelete(d.id)}
                  >
                    <TrashIcon />
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
