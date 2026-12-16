"use client";
import { createContext, useContext } from "react";
import type { SimResult } from "@/engine/types";

export interface SimContextValue {
  result: SimResult;
  reducedMotion: boolean;
  /** Share of each edge's particles to draw (1 = all), so large graphs stay smooth. */
  particleScale: number;
}

export const SimContext = createContext<SimContextValue | null>(null);

export function useSim(): SimContextValue {
  const v = useContext(SimContext);
  if (!v) throw new Error("useSim must be used inside <SimContext.Provider>");
  return v;
}
