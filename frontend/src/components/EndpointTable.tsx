"use client";
import type { SimResult } from "@/engine/types";
import { fmtMs, fmtPct, fmtRps } from "@/lib/format";
import type { ArchNode } from "@/lib/graph";

/**
 * Per-endpoint results. Each Client Traffic node is one traffic profile (an
 * endpoint or a user group), with its own rate, read/write mix and payload.
 */
export function EndpointTable({
  clients,
  result,
  onSelect,
}: {
  clients: ArchNode[];
  result: SimResult;
  onSelect: (id: string) => void;
}) {
  if (clients.length < 2) return null;
  return (
    <section className="endpoints" aria-label="Traffic by endpoint">
      <h3>By endpoint</h3>
      <table>
        <thead>
          <tr>
            <th scope="col">Traffic</th>
            <th scope="col">Rate</th>
            <th scope="col">OK</th>
            <th scope="col">p99</th>
          </tr>
        </thead>
        <tbody>
          {clients.map((c) => {
            const m = result.nodes[c.id];
            if (!m) return null;
            const ok = 1 - m.failRate;
            return (
              <tr key={c.id}>
                <th scope="row">
                  <button type="button" className="linklike" onClick={() => onSelect(c.id)}>
                    {c.data.label}
                  </button>
                </th>
                <td>{fmtRps(m.inRps)}/s</td>
                <td className={ok < 0.99 ? "is-bad" : undefined}>{c.data.down ? "off" : fmtPct(ok, 1)}</td>
                <td className={m.e2eP99Ms > 250 ? "is-bad" : m.e2eP99Ms > 50 ? "is-warn" : undefined}>{fmtMs(m.e2eP99Ms)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
