"use client";
import { useEffect, useRef, useState } from "react";

/**
 * `value`, but updated at most every `ms` while only `value` changes. When
 * `key` changes (a real edit rather than a simulation tick) it updates at once.
 */
export function useThrottledValue<T>(value: T, key: string, ms: number): T {
  const [out, setOut] = useState(value);
  const last = useRef({ key, at: 0 });
  useEffect(() => {
    const now = Date.now();
    if (key !== last.current.key || now - last.current.at >= ms) {
      last.current = { key, at: now };
      setOut(value);
      return;
    }
    const t = window.setTimeout(() => {
      last.current = { key, at: Date.now() };
      setOut(value);
    }, ms - (now - last.current.at));
    return () => window.clearTimeout(t);
  }, [value, key, ms]);
  return key !== last.current.key ? value : out;
}

/** `value` once it has stopped changing for `ms` (immediately when `ms` is 0). */
export function useDebouncedValue<T>(value: T, ms: number): T {
  const [out, setOut] = useState(value);
  useEffect(() => {
    if (ms <= 0) {
      setOut(value);
      return;
    }
    const t = window.setTimeout(() => setOut(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return ms <= 0 ? value : out;
}
