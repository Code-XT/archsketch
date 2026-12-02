/**
 * M/M/c queueing approximations.
 *
 * Offered load `a` is measured in Erlangs (busy-server-seconds per second,
 * i.e. Σ λ_k · s_k). With `c` servers, utilisation ρ = a / c.
 */

/**
 * Erlang C: probability that an arriving request has to wait.
 * Uses the numerically stable Erlang-B recurrence, so it works for thousands of servers.
 */
export function erlangC(c: number, a: number): number {
  if (a <= 0) return 0;
  if (!Number.isFinite(c)) return 0;
  const servers = Math.max(1, Math.floor(c));
  const rho = a / servers;
  if (rho >= 1) return 1;
  let b = 1;
  for (let k = 1; k <= servers; k++) b = (a * b) / (k + a * b);
  return b / (1 - rho * (1 - b));
}

export interface StationLatency {
  /** Probability of waiting (Erlang C). */
  pWait: number;
  /** Mean queueing wait (ms). */
  meanWaitMs: number;
  /** Queueing wait quantiles (ms). */
  waitP50Ms: number;
  waitP99Ms: number;
}

/**
 * Wait-time quantiles for an M/M/c queue. The conditional wait is exponential with
 * rate (cμ − λ), so P(Wq > t) = C · exp(−(cμ − λ) t), giving
 * t_q = ln(C / (1 − q)) / (cμ − λ) when C > 1 − q, else 0.
 *
 * @param c servers
 * @param a offered load in Erlangs (must be < c)
 * @param meanServiceMs mean service time of the mix (ms)
 */
export function mmcWait(c: number, a: number, meanServiceMs: number): StationLatency {
  if (a <= 0 || !Number.isFinite(c) || meanServiceMs <= 0) {
    return { pWait: 0, meanWaitMs: 0, waitP50Ms: 0, waitP99Ms: 0 };
  }
  const servers = Math.max(1, Math.floor(c));
  const C = erlangC(servers, a);
  // Drain rate in requests/ms: (c − a) / s.
  const drain = (servers - a) / meanServiceMs;
  if (drain <= 0) return { pWait: 1, meanWaitMs: Infinity, waitP50Ms: Infinity, waitP99Ms: Infinity };
  const q = (p: number) => (C > 1 - p ? Math.log(C / (1 - p)) / drain : 0);
  return { pWait: C, meanWaitMs: C / drain, waitP50Ms: q(0.5), waitP99Ms: q(0.99) };
}

/** Quantile of an exponential service time with the given mean. */
export function expQuantile(meanMs: number, p: number): number {
  return meanMs * Math.log(1 / (1 - p));
}
