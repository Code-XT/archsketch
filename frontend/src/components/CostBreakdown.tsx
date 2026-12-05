"use client";
import { AVG_TO_PEAK } from "@/engine/cost";
import type { CostBreakdown as Cost, CostCategory } from "@/engine/types";
import { fmtUsd } from "@/lib/format";

export const CATEGORY_LABEL: Record<CostCategory, string> = {
  compute: "Compute",
  database: "Managed database",
  cache: "Cache",
  messaging: "Messaging",
  network: "Network & requests",
  storage: "Storage",
};

/** Distinct, mutually distinguishable hues that stay clear of the traffic signal colours. */
export const CATEGORY_COLOR: Record<CostCategory, string> = {
  compute: "#7db3ff",
  database: "#b49cff",
  cache: "#ff8fc7",
  messaging: "#5fd4e6",
  network: "#c9d6e6",
  storage: "#8a9bb5",
};

const ORDER: CostCategory[] = ["compute", "database", "cache", "messaging", "network", "storage"];

export function CostBar({ cost }: { cost: Cost }) {
  if (cost.total <= 0) return <div className="costbar costbar--empty" />;
  return (
    <div className="costbar" role="img" aria-label="Monthly cost by category">
      {ORDER.filter((c) => cost.byCategory[c] > 0).map((c) => (
        <span
          key={c}
          style={{ width: `${(cost.byCategory[c] / cost.total) * 100}%`, background: CATEGORY_COLOR[c] }}
          title={`${CATEGORY_LABEL[c]}: ${fmtUsd(cost.byCategory[c])}/mo`}
        />
      ))}
    </div>
  );
}

export function CostBreakdown({ cost }: { cost: Cost }) {
  return (
    <section className="cost" aria-label="Estimated monthly cost">
      <div className="cost__head">
        <h3>Estimated monthly cost</h3>
        <strong>{fmtUsd(cost.total)}</strong>
      </div>
      <CostBar cost={cost} />
      <ul className="cost__cats">
        {ORDER.filter((c) => cost.byCategory[c] > 0).map((c) => (
          <li key={c}>
            <span className="cost__swatch" style={{ background: CATEGORY_COLOR[c] }} />
            <span>{CATEGORY_LABEL[c]}</span>
            <span className="cost__amt">{fmtUsd(cost.byCategory[c])}</span>
          </li>
        ))}
      </ul>
      {cost.lines.length > 0 && (
        <details className="cost__lines">
          <summary>Line items</summary>
          <ul>
            {cost.lines.map((l, i) => (
              <li key={i}>
                <span>{l.label}</span>
                <span className="cost__amt">{fmtUsd(l.monthly)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="cost__note">
        On-demand list prices, 730 h/month. Request and bandwidth charges assume average traffic is {Math.round(AVG_TO_PEAK * 100)}%
        of the simulated peak.
      </p>
    </section>
  );
}
