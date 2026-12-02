import { describe, expect, it } from "vitest";
import { erlangC, expQuantile, mmcWait } from "../queueing";

describe("erlangC", () => {
  it("matches M/M/1: P(wait) = rho", () => {
    expect(erlangC(1, 0.5)).toBeCloseTo(0.5, 10);
    expect(erlangC(1, 0.9)).toBeCloseTo(0.9, 10);
  });

  it("matches the closed form for M/M/2", () => {
    // c=2, a=1 → C = 1/3
    expect(erlangC(2, 1)).toBeCloseTo(1 / 3, 10);
  });

  it("is 0 with no load and 1 at or above saturation", () => {
    expect(erlangC(4, 0)).toBe(0);
    expect(erlangC(4, 4)).toBe(1);
    expect(erlangC(4, 9)).toBe(1);
  });

  it("stays finite and in [0,1] for thousands of servers", () => {
    const c = erlangC(5000, 4900);
    expect(Number.isFinite(c)).toBe(true);
    expect(c).toBeGreaterThan(0);
    expect(c).toBeLessThan(1);
  });

  it("decreases with more servers at equal utilisation (economies of scale)", () => {
    expect(erlangC(100, 80)).toBeLessThan(erlangC(10, 8));
  });
});

describe("mmcWait", () => {
  it("reproduces the M/M/1 mean wait Wq = rho / (mu - lambda)", () => {
    // s = 10 ms, rho = 0.5 → mu = 100/s, lambda = 50/s → Wq = 0.5/50 s = 10 ms
    const w = mmcWait(1, 0.5, 10);
    expect(w.meanWaitMs).toBeCloseTo(10, 6);
    expect(w.pWait).toBeCloseTo(0.5, 10);
  });

  it("gives p99 >= p50 >= 0 and grows sharply near saturation", () => {
    const light = mmcWait(8, 4, 5);
    const heavy = mmcWait(8, 7.8, 5);
    expect(light.waitP99Ms).toBeGreaterThanOrEqual(light.waitP50Ms);
    expect(light.waitP50Ms).toBeGreaterThanOrEqual(0);
    expect(heavy.waitP99Ms).toBeGreaterThan(light.waitP99Ms * 10);
  });

  it("quantile satisfies P(Wq > t) = 1%", () => {
    const c = 4;
    const a = 3.5;
    const s = 8;
    const w = mmcWait(c, a, s);
    const tail = erlangC(c, a) * Math.exp(-((c - a) / s) * w.waitP99Ms);
    expect(tail).toBeCloseTo(0.01, 8);
  });

  it("is zero for idle or infinite-capacity stations", () => {
    expect(mmcWait(4, 0, 5).waitP99Ms).toBe(0);
    expect(mmcWait(Infinity, 10, 5).waitP99Ms).toBe(0);
  });
});

describe("expQuantile", () => {
  it("median of an exponential is mean·ln2", () => {
    expect(expQuantile(10, 0.5)).toBeCloseTo(10 * Math.LN2, 10);
  });
});
