import { describe, expect, it } from 'vitest';
import { OmniAbResult } from '@gemel/sdk';
import {
  DT_GRID,
  analyticLossBpsPerDay,
  arbStep,
  arbLossAtBatches,
  buildModel,
  fixedBatches,
  newPool,
  poissonGbmBatches,
  pTradeAnalytic,
  seededGbm,
  sigmaPerSqrtSec,
  simulateArbLoss,
  type Row,
} from '../src/model/lvr.ts';

const FEE = 3000;
const KEEP = 1 - FEE / 1e6;
const T0 = 1_796_162_400;

describe('lvr analytic', () => {
  it('sigma_fromSeededGbm: realized sigma of a 1e-4/sqrt(s) GBM is within 3%', () => {
    const rows = seededGbm({ seed: 7, sigma: 1e-4, n: 86_400, t0: T0 });
    expect(rows.length).toBe(86_400);
    expect(Math.abs(sigmaPerSqrtSec(rows) / 1e-4 - 1)).toBeLessThan(0.03);
  });

  it('pTrade_value: sigma 1e-4, fee 3000, dt 1 -> 0.02303', () => {
    expect(Math.abs(pTradeAnalytic(1e-4, FEE, 1) - 0.02303)).toBeLessThan(1e-5);
  });

  it('pTrade_analyticLoss: sigma^2/8 * pTrade per second, in bps per day', () => {
    const p = pTradeAnalytic(1e-4, FEE, 7);
    expect(analyticLossBpsPerDay(1e-4, FEE, 7)).toBeCloseTo(((1e-8 / 8) * p * 86_400 * 1e4), 12);
  });
});

describe('lvr simulator', () => {
  it('sim_flatPrice_noLoss: a constant path never trades', () => {
    const rows: Row[] = Array.from({ length: 3_600 }, (_, i) => [T0 + i, 1_650e8] as Row);
    for (const dt of DT_GRID) {
      const r = simulateArbLoss(rows, FEE, dt);
      expect(r.lossBpsPerDay).toBe(0);
      expect(r.tradesPerHour).toBe(0);
    }
  });

  it('sim_noTradeInsideFeeBand: moves up to the band edge are never arbitraged', () => {
    const p0 = 1_650e8;
    const inside = [1, 1 / KEEP - 1e-9, 1, KEEP + 1e-9, 1, 1.002, 0.998];
    const rows: Row[] = inside.map((m, i) => [T0 + i, p0 * m] as Row);
    expect(simulateArbLoss(rows, FEE, 1).tradesPerHour).toBe(0);
    const out: Row[] = [[T0, p0], [T0 + 1, p0 * (1 / KEEP) * 1.0001]];
    const r = arbLossAtBatches(out, FEE, [T0 + 1]);
    expect(r.trades).toBe(1);
    expect(r.lossBpsPerDay).toBeGreaterThan(0);
  });

  it('sim_knownJump_matchesClosedForm: profit = L*sqrtP*(u - 1/sqrt(keep))^2 and the pool lands on the band edge', () => {
    const p0 = 1_000;
    for (const pRef of [1_013, 987, 1_100, 900]) {
      const pool = newPool(p0);
      const L = Math.sqrt(pool.x * pool.y);
      const u = Math.sqrt(pRef / p0);
      const up = pRef > p0;
      const step = arbStep(pool, pRef, FEE);
      const expected = up
        ? L * Math.sqrt(p0) * (u - 1 / Math.sqrt(KEEP)) ** 2
        : L * Math.sqrt(p0) * (1 - u / Math.sqrt(KEEP)) ** 2;
      expect(step.traded).toBe(true);
      expect(step.profit / expected - 1).toBeCloseTo(0, 9);
      const post = step.pool.y / step.pool.x;
      expect(post / (up ? KEEP * pRef : pRef / KEEP) - 1).toBeCloseTo(0, 12);
      // marked at the reference price the profit is (z - fee)^2 / 8 of pool value to leading order
      const z = Math.abs(Math.log(pRef / p0));
      if (z < 0.02) expect(step.lossFrac / ((z + Math.log(KEEP)) ** 2 / 8) - 1).toBeCloseTo(0, 1);
    }
  });

  it('sim_kNonDecreasing_lpLossEqualsArbProfit: curve k never falls and the LP gives up exactly the arb profit', () => {
    let pool = newPool(1_650);
    const path = [1_660, 1_700, 1_640, 1_500, 1_520, 1_800, 1_805, 1_650];
    for (const pRef of path) {
      const k0 = pool.x * pool.y;
      const lpBefore = pool.x * pRef + pool.y + pool.feeX * pRef + pool.feeY;
      const step = arbStep(pool, pRef, FEE);
      const k1 = step.pool.x * step.pool.y;
      expect(k1).toBeGreaterThanOrEqual(k0 * (1 - 1e-12));
      expect(step.pool.feeX).toBeGreaterThanOrEqual(pool.feeX);
      expect(step.pool.feeY).toBeGreaterThanOrEqual(pool.feeY);
      const lpAfter = step.pool.x * pRef + step.pool.y + step.pool.feeX * pRef + step.pool.feeY;
      expect(lpBefore - lpAfter).toBeCloseTo(step.profit, 9);
      expect(step.profit).toBeGreaterThanOrEqual(0);
      pool = step.pool;
    }
  });

  it('sim_fixedBatches_phase: every offset of the grid lands on its own seconds and covers the path', () => {
    const rows: Row[] = Array.from({ length: 11 }, (_, i) => [T0 + i, 1_650e8] as Row);
    expect(fixedBatches(rows, 3)).toEqual([T0 + 3, T0 + 6, T0 + 9]);
    expect(fixedBatches(rows, 3, 1)).toEqual([T0 + 1, T0 + 4, T0 + 7, T0 + 10]);
    expect(fixedBatches(rows, 3, 2)).toEqual([T0 + 2, T0 + 5, T0 + 8]);
    const all = [0, 1, 2].flatMap((p) => fixedBatches(rows, 3, p)).sort((a, b) => a - b);
    expect(all).toEqual(rows.slice(1).map((r) => r[0]));
    expect(() => fixedBatches(rows, 3, 3)).toThrow();
  });

  it('sim_lossGrowsWithDt: on a seeded GBM the loss is non-decreasing over the grid', () => {
    const rows = seededGbm({ seed: 11, sigma: 1e-4, n: 86_400, t0: T0 });
    const losses = DT_GRID.map((dt) => simulateArbLoss(rows, FEE, dt).lossBpsPerDay);
    expect(losses[0]).toBeGreaterThan(0);
    for (let i = 1; i < losses.length; i++) expect(losses[i]).toBeGreaterThanOrEqual(losses[i - 1]);
  });

  it('sim_poissonBatches_matchAnalytic: with exponential batch gaps the simulator reproduces the closed form', () => {
    const sigma = 3e-4;
    for (const dt of [1, 7]) {
      const rows = poissonGbmBatches({ seed: 5, sigma, meanDtSec: dt, n: 400_000, t0: T0 });
      const sim = arbLossAtBatches(rows, FEE, rows.slice(1).map((r) => r[0]));
      expect(sim.lossBpsPerDay / analyticLossBpsPerDay(sigma, FEE, dt) - 1).toBeLessThan(0.1);
      expect(sim.lossBpsPerDay / analyticLossBpsPerDay(sigma, FEE, dt) - 1).toBeGreaterThan(-0.1);
      expect(sim.trades / sim.batches / pTradeAnalytic(sigma, FEE, dt) - 1).toBeLessThan(0.1);
      expect(sim.trades / sim.batches / pTradeAnalytic(sigma, FEE, dt) - 1).toBeGreaterThan(-0.1);
    }
  });
});

describe('lvr model', () => {
  it('ratio7to1_computed: ratios are row 7 over row 1 and the model validates', () => {
    const rows = seededGbm({ seed: 3, sigma: 1e-4, n: 21_600, t0: T0 });
    const m = buildModel(rows, { feePips: FEE, source: 'binance:ETHUSDT:1s' });
    const r1 = m.rows.find((r) => r.dtSec === 1)!;
    const r7 = m.rows.find((r) => r.dtSec === 7)!;
    expect(m.rows.map((r) => r.dtSec)).toEqual([...DT_GRID]);
    expect(m.ratio7to1.analytic).toBe(r7.analyticLossBpsPerDay / r1.analyticLossBpsPerDay);
    expect(m.ratio7to1.sim).toBe(r7.simLossBpsPerDay / r1.simLossBpsPerDay);
    expect(m.n).toBe(21_600);
    const parsed = OmniAbResult.parse({
      schema: 'gemel.omniab/1',
      generatedAt: new Date(0).toISOString(),
      gitSha: 'test',
      inputs: {},
      model: m,
      live: null,
    });
    expect(parsed.model.feePips).toBe(3000);
  });
});
