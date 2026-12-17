/// <reference lib="webworker" />
import { analyzeDesign } from "@/engine/analysis";
import { auditGraph } from "@/engine/audit";
import type { SimGraph } from "@/engine/types";

self.onmessage = (e: MessageEvent<{ id: number; graph: SimGraph }>) => {
  const { id, graph } = e.data;
  try {
    self.postMessage({ id, analysis: analyzeDesign(graph, auditGraph) });
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
