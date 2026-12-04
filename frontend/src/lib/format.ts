export function fmtRps(n: number): string {
  if (!Number.isFinite(n)) return "∞";
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  if (n > 0 && n < 10) return n.toFixed(1);
  return Math.round(n).toString();
}

export function fmtMs(ms: number): string {
  if (!Number.isFinite(ms)) return "∞";
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms >= 10) return `${Math.round(ms)} ms`;
  return `${ms.toFixed(1)} ms`;
}

export function fmtUsd(n: number): string {
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e5) return `$${Math.round(n / 1e3)}k`;
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

export function fmtPct(f: number, digits = 1): string {
  if (!Number.isFinite(f)) return "∞";
  return `${(f * 100).toFixed(digits)}%`;
}

export function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec)) return "∞";
  if (sec < 1) return `${Math.round(sec * 1000)} ms`;
  if (sec < 90) return `${Math.round(sec)} s`;
  if (sec < 5400) return `${Math.round(sec / 60)} min`;
  return `${(sec / 3600).toFixed(1)} h`;
}
