/// <reference lib="webworker" />
import { blastRadius, runScenario, type Scenario } from "@/engine/chaos";
import type { SimGraph } from "@/engine/types";

type Job = { id: number; type: "scenario"; graph: SimGraph; scenario: Scenario } | { id: number; type: "blast"; graph: SimGraph };

self.onmessage = (e: MessageEvent<Job>) => {
  const job = e.data;
  try {
    if (job.type === "scenario") self.postMessage({ id: job.id, run: runScenario(job.graph, job.scenario) });
    else self.postMessage({ id: job.id, blast: blastRadius(job.graph) });
  } catch (err) {
    self.postMessage({ id: job.id, error: String(err) });
  }
};
