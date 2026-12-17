"use client";
import { useEffect, useRef, useState } from "react";
import type { FixPreview } from "@/engine/analysis";
import type { AuditReport, Severity } from "@/engine/audit";
import { effectText } from "./InsightBar";
import { validateOps, type GraphFix, type PatchOp } from "@/engine/patch";
import type { SimGraph } from "@/engine/types";
import type { CritiqueResponse } from "@/server/critic";

const SEVERITY_LABEL: Record<Severity, string> = { critical: "Critical", warning: "Warning", info: "Suggestion" };

interface Props {
  open: boolean;
  onClose: () => void;
  graph: SimGraph;
  graphKey: string;
  /** Computed by the workbench (throttled while the simulation ticks). */
  audit: AuditReport | null;
  /** Predicted effect of each fix, by finding id (from the analysis worker). */
  previews: Record<string, FixPreview>;
  onApply: (ops: PatchOp[]) => void;
  onFocus: (ids: string[]) => void;
  /** Light up components on the canvas while a finding is hovered (null to clear). */
  onHighlight: (ids: string[] | null) => void;
}

/** Components a fix touches, plus the ones the finding is about. */
function affected(nodeIds: string[] | undefined, fix?: GraphFix) {
  const ids = new Set(nodeIds ?? []);
  for (const o of fix?.ops ?? []) {
    if (o.op === "update") ids.add(o.id);
    if (o.op === "add") ids.add(o.node.id);
    if (o.op === "connect") {
      ids.add(o.source);
      ids.add(o.target);
    }
  }
  return [...ids];
}

function FindingCard({
  severity,
  title,
  detail,
  fix,
  nodeIds,
  graph,
  preview,
  onApply,
  onFocus,
  onHighlight,
}: {
  severity: Severity;
  title: string;
  detail: string;
  fix?: GraphFix;
  nodeIds?: string[];
  graph: SimGraph;
  preview?: FixPreview;
  onApply: (ops: PatchOp[]) => void;
  onFocus: (ids: string[]) => void;
  onHighlight?: (ids: string[] | null) => void;
}) {
  // Re-validate against the current graph: the design may have changed since the review.
  const ops = fix ? validateOps(graph, fix.ops) : null;
  return (
    <li
      className={`finding finding--${severity}`}
      onPointerEnter={() => onHighlight?.(affected(nodeIds, fix))}
      onPointerLeave={() => onHighlight?.(null)}
    >
      <div className="finding__sev">{SEVERITY_LABEL[severity]}</div>
      <h4 className="finding__title">{title}</h4>
      <p className="finding__detail">{detail}</p>
      {fix && preview && (
        <p className="finding__preview">
          <span>If applied:</span> {effectText(preview)}
        </p>
      )}
      <div className="finding__actions">
        {fix && (
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={!ops}
            title={ops ? undefined : "The design changed since this review; re-run it to get a fresh fix."}
            onClick={() => ops && onApply(ops)}
          >
            Auto-fix: {fix.label}
          </button>
        )}
        {nodeIds && nodeIds.length > 0 && (
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => onFocus(nodeIds)}>
            Show on canvas
          </button>
        )}
      </div>
    </li>
  );
}

export function AnalyzeDrawer({ open, onClose, graph, graphKey, audit, previews, onApply, onFocus, onHighlight }: Props) {
  const [ai, setAi] = useState<{ review: CritiqueResponse; key: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<{ groq: boolean; gemini: boolean } | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    if (!providers)
      fetch("/api/critique")
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => j && setProviders(j.providers))
        .catch(() => setProviders({ groq: false, gemini: false }));
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, providers]);

  const runAi = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/critique", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ graph }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error ?? `Review failed (${res.status}).`);
      setAi({ review: j as CritiqueResponse, key: graphKey });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Review failed.");
    } finally {
      setLoading(false);
    }
  };

  const hasKey = providers && (providers.groq || providers.gemini);
  const stale = ai && ai.key !== graphKey;

  return (
    <aside className={`drawer ${open ? "is-open" : ""}`} aria-label="Architecture review" aria-hidden={!open} inert={!open}>
      <header className="drawer__head">
        <h2>Architecture review</h2>
        <button ref={closeRef} type="button" className="btn btn--sm btn--ghost" onClick={onClose}>
          Close
        </button>
      </header>

      {audit && (
        <>
          <section className="drawer__score" aria-label="Score">
            <span className={`grade grade--${audit.grade}`}>{audit.grade}</span>
            <div>
              <p className="drawer__score-num">{audit.score} / 100</p>
              <p className="drawer__muted">
                Offline audit: SPOF chaos probe, saturation, caching, write path, rate limiting and queue health. Updates live as you edit.
              </p>
            </div>
          </section>

          {audit.findings.length === 0 ? (
            <p className="drawer__empty">No issues under the current load. Spike traffic or kill a component and look again.</p>
          ) : (
            <ul className="findings">
              {audit.findings.map((f) => (
                <FindingCard
                  key={f.id}
                  {...f}
                  graph={graph}
                  preview={previews[f.id]}
                  onApply={onApply}
                  onFocus={onFocus}
                  onHighlight={onHighlight}
                />
              ))}
            </ul>
          )}
        </>
      )}

      {/* Optional: only offered when the server has an LLM key. Everything above works without one. */}
      {providers && !hasKey && (
        <section className="drawer__ai" aria-label="AI review">
          <h3>AI review (optional)</h3>
          <p className="drawer__muted">
            Not enabled on this deployment. Everything above runs offline. To add AI scaling advice, set GROQ_API_KEY or
            GEMINI_API_KEY on the server.
          </p>
        </section>
      )}
      {hasKey && (
        <section className="drawer__ai" aria-label="AI review">
          <h3>Deep review with AI</h3>
          <p className="drawer__muted">
            Sends this topology and its simulated metrics to {providers!.groq ? "Groq" : "Gemini"} (free tier) for scaling advice
            and fixes. Every suggested change is validated before you can apply it.
          </p>
          <button type="button" className="btn btn--primary" onClick={runAi} disabled={loading}>
            {loading ? "Reviewing…" : ai ? "Run the review again" : "Run AI review"}
          </button>
          {error && (
            <p className="drawer__error" role="alert">
              {error}
            </p>
          )}
          {ai && (
            <div className="ai-result" aria-live="polite">
              <p className="ai-result__source">
                {ai.review.source === "offline"
                  ? "The AI reviewer was unavailable; showing the offline audit"
                  : `Reviewed by ${ai.review.source === "groq" ? "Groq" : "Gemini"} (${ai.review.model})`}
                {stale && <span className="ai-result__stale"> (the design changed since this review)</span>}
              </p>
              {ai.review.source !== "offline" && <p className="ai-result__summary">{ai.review.summary}</p>}
              {ai.review.source !== "offline" && (
                <ul className="findings">
                  {ai.review.recommendations.map((r, i) => (
                    <FindingCard key={i} {...r} graph={graph} onApply={onApply} onFocus={onFocus} onHighlight={onHighlight} />
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      )}
    </aside>
  );
}
