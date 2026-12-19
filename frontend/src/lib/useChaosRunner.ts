"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { blastRadius, runScenario, type Scenario, type ScenarioRun } from "@/engine/chaos";
import type { SimGraph } from "@/engine/types";

export type BlastReport = ReturnType<typeof blastRadius>;

/**
 * Runs game days and blast-radius sweeps in a Web Worker (a run is hundreds of
 * simulations). Only the latest request of each kind is kept.
 */
export function useChaosRunner() {
  const worker = useRef<Worker | null>(null);
  const seq = useRef(0);
  const latest = useRef<{ scenario: number; blast: number }>({ scenario: 0, blast: 0 });
  const [run, setRun] = useState<ScenarioRun | null>(null);
  const [blast, setBlast] = useState<{ report: BlastReport; forKey: string } | null>(null);
  const [busy, setBusy] = useState({ scenario: false, blast: false });
  const mark = (type: "scenario" | "blast", on: boolean) => setBusy((b) => ({ ...b, [type]: on }));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof Worker === "undefined") return;
    try {
      const w = new Worker(new URL("./chaos.worker.ts", import.meta.url));
      worker.current = w;
    } catch {
      worker.current = null;
    }
    return () => worker.current?.terminate();
  }, []);

  const send = useCallback(<T,>(type: "scenario" | "blast", payload: object, compute: () => T, done: (r: T) => void) => {
    const id = ++seq.current;
    latest.current[type] = id;
    mark(type, true);
    setError(null);
    const w = worker.current;
    if (!w) {
      // No worker: compute after the spinner has painted.
      window.setTimeout(() => {
        try {
          done(compute());
        } catch (e) {
          setError(String(e));
        }
        mark(type, false);
      }, 30);
      return;
    }
    w.onmessage = (e: MessageEvent<{ id: number; run?: ScenarioRun; blast?: BlastReport; error?: string }>) => {
      const d = e.data;
      if (d.run && d.id === latest.current.scenario) {
        setRun(d.run);
        mark("scenario", false);
      } else if (d.blast && d.id === latest.current.blast) {
        doneBlast.current?.(d.blast);
        mark("blast", false);
      } else if (d.error) {
        setError(d.error);
        setBusy({ scenario: false, blast: false });
      }
    };
    w.postMessage({ id, type, ...payload });
  }, []);

  const startScenario = useCallback(
    (graph: SimGraph, scenario: Scenario) => send("scenario", { graph, scenario }, () => runScenario(graph, scenario), setRun),
    [send],
  );
  const doneBlast = useRef<((r: BlastReport) => void) | null>(null);
  const startBlast = useCallback(
    (graph: SimGraph, forKey: string) => {
      const done = (report: BlastReport) => setBlast({ report, forKey });
      doneBlast.current = done;
      send("blast", { graph }, () => blastRadius(graph), done);
    },
    [send],
  );

  return { run, setRun, blast, busy, error, startScenario, startBlast };
}
