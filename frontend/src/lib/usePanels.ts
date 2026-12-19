"use client";
import { useCallback, useEffect, useState } from "react";

export type LeftPanel = "designs" | "components" | "chaos" | null;
const KEY = "archsketch.layout.v1";
/** Below this width the side panels float over the canvas instead of squeezing it. */
export const NARROW_QUERY = "(max-width: 1100px)";

/**
 * Which side panels are open. On wide screens the choice is remembered; on
 * narrow ones panels open as overlays and start closed, so the canvas gets the room.
 */
export function usePanels() {
  const [left, setLeftState] = useState<LeftPanel>("components");
  const [right, setRightState] = useState(true);
  const [narrow, setNarrow] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia(NARROW_QUERY);
    const apply = () => {
      setNarrow(mq.matches);
      if (mq.matches) {
        setLeftState(null);
        setRightState(false);
        return;
      }
      try {
        const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as { left?: unknown; right?: unknown } | null;
        if (saved) {
          setLeftState(saved.left === "designs" || saved.left === "components" || saved.left === "chaos" ? saved.left : null);
          setRightState(saved.right !== false);
        }
      } catch {
        /* storage blocked or corrupt: keep defaults */
      }
    };
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  const persist = useCallback(
    (l: LeftPanel, r: boolean) => {
      if (narrow) return;
      try {
        localStorage.setItem(KEY, JSON.stringify({ left: l, right: r }));
      } catch {
        /* ignore */
      }
    },
    [narrow],
  );

  const setLeft = useCallback(
    (l: LeftPanel) => {
      setLeftState(l);
      // On narrow screens only one overlay at a time.
      if (narrow && l) setRightState(false);
      persist(l, narrow ? false : right);
    },
    [narrow, persist, right],
  );
  const setRight = useCallback(
    (r: boolean) => {
      setRightState(r);
      if (narrow && r) setLeftState(null);
      persist(narrow ? null : left, r);
    },
    [narrow, persist, left],
  );
  return { left, right, narrow, setLeft, setRight };
}
