"use client";
import { KIND_ORDER, SPECS } from "@/engine/catalog";
import type { NodeKind } from "@/engine/types";
import { KindIcon } from "./KindIcon";

export const DRAG_MIME = "application/x-archsketch-kind";

const GROUPS = ["Edge & Routing", "Compute & Async", "Storage & Caching", "External"] as const;

export function Palette({ onAdd }: { onAdd: (kind: NodeKind) => void }) {
  return (
    <section className="palette-section" aria-label="Component palette">
      <h2 className="sidebar__title">Components</h2>
      <p className="palette__hint">Drag onto the canvas, or click to add.</p>
      {GROUPS.map((group) => (
        <section key={group} className="palette__group">
          <h3 className="palette__heading">{group}</h3>
          <ul>
            {KIND_ORDER.filter((k) => SPECS[k].group === group).map((kind) => (
              <li key={kind}>
                <button
                  type="button"
                  className="palette__item"
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(DRAG_MIME, kind);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onClick={() => onAdd(kind)}
                  title={SPECS[kind].description}
                >
                  <KindIcon kind={kind} size={16} />
                  <span>{SPECS[kind].title}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
