"use client";
import { useEffect, useRef, useState } from "react";
import { analyzeDesign, type DesignAnalysis } from "@/engine/analysis";
import { auditGraph } from "@/engine/audit";
import type { SimGraph } from "@/engine/types";

/**
 * Headroom, load curve, steady-state review and fix previews for `graph`,
 * computed in a Web Worker once edits pause, so the canvas never stalls.
 * Keeps the previous answer (marked stale) while a new one is computed.
 */
export function useAnalysis(graph: SimGraph, delayMs = 250): { analysis: DesignAnalysis | null; stale: boolean } {
  const [state, setState] = useState<{ analysis: DesignAnalysis | null; forKey: string }>({ analysis: null, forKey: "" });
  const worker = useRef<Worker | null>(null);
  const seq = useRef(0);
  const key = JSON.stringify(graph);

  useEffect(() => {
    if (typeof Worker === "undefined") return;
    try {
      worker.current = new Worker(new URL("./analysis.worker.ts", import.meta.url));
    } catch {
      worker.current = null;
    }
    return () => worker.current?.terminate();
  }, []);

  useEffect(() => {
    const id = ++seq.current;
    const t = window.setTimeout(() => {
      const w = worker.current;
      if (!w) {
        // No worker (old browser or blocked): compute here, after the pause.
        setState({ analysis: analyzeDesign(graph, auditGraph), forKey: key });
        return;
      }
      w.onmessage = (e: MessageEvent<{ id: number; analysis?: DesignAnalysis }>) => {
        if (e.data.id === seq.current && e.data.analysis) setState({ analysis: e.data.analysis, forKey: key });
      };
      w.postMessage({ id, graph });
    }, delayMs);
    return () => window.clearTimeout(t);
    // `key` captures every change to `graph`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, delayMs]);

  return { analysis: state.analysis, stale: state.forKey !== key };
}
