import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OmniAbResult, PricesFile, type OmniAbHour, type OmniAbModel, type OmniAbRow } from '@gemel/sdk';

/**
 * Batch interval vs LP loss to arbitrage.
 *
 * Gemel clears one batch per Reactive block, so the batch interval is the block time. Between batches the pool
 * price is frozen while the outside market moves; at each batch an arbitrageur trades the pool back to the edge
 * of the fee band around the outside price. What the arbitrageur earns, the LP loses (loss-versus-rebalancing
 * with fees). Two estimates side by side, both MODELED:
 *  - closed form: Milionis, Moallemi, Roughgarden (2023), "Automated Market Making and Arbitrage Profits in the
 *    Presence of Fees" - GBM price, Poisson batch arrivals with mean dt, constant-product pool;
 *  - simulation: the same pool trading only every dt seconds on a real one-second price path.
 */

/** [unix seconds, price]. Prices may be any positive scale (E8 integers in the data files). */
export type Row = readonly [number, number];

export const DT_GRID = [1, 2, 3, 5, 7, 10, 12] as const;
export const FEE_PIPS = 3000;
const DAY_SEC = 86_400;
const HOUR_SEC = 3_600;

/** Realized sigma per sqrt(second): sample standard deviation of log returns, each scaled by 1/sqrt(gap). */
export function sigmaPerSqrtSec(rows: readonly Row[]): number {
  if (rows.length < 3) throw new Error('sigmaPerSqrtSec: need at least 3 rows');
  let n = 0;
  let mean = 0;
  let m2 = 0;
  for (let i = 1; i < rows.length; i++) {
    const gap = rows[i][0] - rows[i - 1][0];
    if (!(gap > 0)) throw new Error(`sigmaPerSqrtSec: timestamps not increasing at row ${i}`);
    const r = Math.log(rows[i][1] / rows[i - 1][1]) / Math.sqrt(gap);
    n++;
    const d = r - mean;
    mean += d / n;
    m2 += d * (r - mean);
  }
  return Math.sqrt(m2 / (n - 1));
}

/** Closed form: chance that a batch carries an arbitrage trade, 1 / (1 + fee / (sigma * sqrt(dt / 2))). */
export function pTradeAnalytic(sigma: number, feePips: number, dtSec: number): number {
  if (sigma <= 0) return 0;
  const fee = feePips / 1e6;
  return 1 / (1 + fee / (sigma * Math.sqrt(dtSec / 2)));
}

/** Closed form: LP loss rate sigma^2 / 8 * pTrade per second, as bps of pool value per day. */
export function analyticLossBpsPerDay(sigma: number, feePips: number, dtSec: number): number {
  return ((sigma * sigma) / 8) * pTradeAnalytic(sigma, feePips, dtSec) * DAY_SEC * 1e4;
}

/**
 * Constant-product pool, x ETH and y USD on the curve (x * y = k). Fees are paid on the input and kept beside
 * the curve (feeX, feeY) for the LP, as in Uniswap v3/v4, so k itself never changes.
 */
export interface Pool {
  x: number;
  y: number;
  feeX: number;
  feeY: number;
}

/** A pool worth `value` (in price units) at `price`. */
export function newPool(price: number, value = 1): Pool {
  return { x: value / (2 * price), y: value / 2, feeX: 0, feeY: 0 };
}

export interface ArbStep {
  pool: Pool;
  traded: boolean;
  /** Arbitrageur profit marked at the reference price = LP loss on this trade. */
  profit: number;
  /** profit over the LP curve position marked at the reference price just before the trade. */
  lossFrac: number;
}

/**
 * One batch: if the reference price sits outside the fee band, the arbitrageur trades to the band edge.
 * keep = 1 - fee. Buy ETH when pRef > p / keep (pool ends at keep * pRef); sell ETH when pRef < keep * p
 * (pool ends at pRef / keep). Inside the band nothing trades.
 */
export function arbStep(pool: Pool, pRef: number, feePips: number): ArbStep {
  const keep = 1 - feePips / 1e6;
  const { x, y } = pool;
  const k = x * y;
  const p = y / x;
  const marked = x * pRef + y;
  if (pRef * keep > p) {
    const target = keep * pRef;
    const x1 = Math.sqrt(k / target);
    const y1 = Math.sqrt(k * target);
    const yToCurve = y1 - y;
    const yIn = yToCurve / keep;
    const profit = (x - x1) * pRef - yIn;
    return { pool: { x: x1, y: y1, feeX: pool.feeX, feeY: pool.feeY + (yIn - yToCurve) }, traded: true, profit, lossFrac: profit / marked };
  }
  if (pRef < keep * p) {
    const target = pRef / keep;
    const x1 = Math.sqrt(k / target);
    const y1 = Math.sqrt(k * target);
    const xToCurve = x1 - x;
    const xIn = xToCurve / keep;
    const profit = y - y1 - xIn * pRef;
    return { pool: { x: x1, y: y1, feeX: pool.feeX + (xIn - xToCurve), feeY: pool.feeY }, traded: true, profit, lossFrac: profit / marked };
  }
  return { pool, traded: false, profit: 0, lossFrac: 0 };
}

export interface ArbLoss {
  lossBpsPerDay: number;
  tradesPerHour: number;
  trades: number;
  batches: number;
  spanSec: number;
  /** Loss per traded batch, for attribution by hour. */
  events: { t: number; lossFrac: number }[];
}

/**
 * The pool opens at the first row's price and trades only at `batchTimes`; the reference price at a batch is
 * the last row at or before it. Loss is summed per trade as a fraction of pool value and scaled to one day.
 */
export function arbLossAtBatches(rows: readonly Row[], feePips: number, batchTimes: readonly number[]): ArbLoss {
  if (rows.length < 2) throw new Error('arbLossAtBatches: need at least 2 rows');
  for (let i = 0; i < rows.length; i++) {
    if (!(rows[i][1] > 0)) throw new Error(`arbLossAtBatches: non-positive price at row ${i}`);
    if (i > 0 && !(rows[i][0] > rows[i - 1][0])) throw new Error(`arbLossAtBatches: timestamps not increasing at row ${i}`);
  }
  const t0 = rows[0][0];
  const tLast = rows[rows.length - 1][0];
  const base = rows[0][1];
  let pool = newPool(1);
  let j = 0;
  let lastT = t0;
  let trades = 0;
  let batches = 0;
  let loss = 0;
  const events: { t: number; lossFrac: number }[] = [];
  for (const b of batchTimes) {
    if (!(b > lastT)) throw new Error(`arbLossAtBatches: batch times must increase and follow the first row (${b})`);
    if (b > tLast) throw new Error(`arbLossAtBatches: batch at ${b} is past the last row (${tLast})`);
    while (j + 1 < rows.length && rows[j + 1][0] <= b) j++;
    const step = arbStep(pool, rows[j][1] / base, feePips);
    batches++;
    if (step.traded) {
      trades++;
      loss += step.lossFrac;
      events.push({ t: b, lossFrac: step.lossFrac });
    }
    pool = step.pool;
    lastT = b;
  }
  const spanSec = lastT - t0;
  if (!(spanSec > 0)) throw new Error('arbLossAtBatches: no batches');
  return {
    lossBpsPerDay: (loss * 1e4 * DAY_SEC) / spanSec,
    tradesPerHour: (trades * HOUR_SEC) / spanSec,
    trades,
    batches,
    spanSec,
    events,
  };
}

/** Batch times t0 + phase + k * dt after the first row and up to the last one (phase in [0, dt)). */
export function fixedBatches(rows: readonly Row[], dtSec: number, phaseSec = 0): number[] {
  if (!(dtSec > 0)) throw new Error('fixedBatches: dt must be positive');
  if (!(phaseSec >= 0 && phaseSec < dtSec)) throw new Error('fixedBatches: phase must be in [0, dt)');
  const t0 = rows[0][0];
  const tLast = rows[rows.length - 1][0];
  const out: number[] = [];
  for (let k = phaseSec > 0 ? 0 : 1; t0 + phaseSec + k * dtSec <= tLast; k++) out.push(t0 + phaseSec + k * dtSec);
  return out;
}

/** The pool trades every dtSec seconds on the given path, the batch grid offset by phaseSec. */
export function simulateArbLoss(rows: readonly Row[], feePips: number, dtSec: number, phaseSec = 0): ArbLoss {
  return arbLossAtBatches(rows, feePips, fixedBatches(rows, dtSec, phaseSec));
}

/** Var of dt-step log returns (overlapping) over dt * var of one-step returns; rows must be one second apart. */
export function varianceRatio(rows: readonly Row[], dt: number): number {
  const v = (h: number) => {
    let n = 0;
    let mean = 0;
    let m2 = 0;
    for (let i = h; i < rows.length; i++) {
      const r = Math.log(rows[i][1] / rows[i - h][1]);
      n++;
      const d = r - mean;
      mean += d / n;
      m2 += d * (r - mean);
    }
    return m2 / (n - 1);
  };
  return v(dt) / (dt * v(1));
}

/** Shape of the one-second log returns: fat tails mean a few jumps carry most of the loss. */
export function returnStats(rows: readonly Row[]): OmniAbModel['returns1s'] {
  const r: number[] = [];
  for (let i = 1; i < rows.length; i++) r.push(Math.log(rows[i][1] / rows[i - 1][1]));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  let m2 = 0;
  let m4 = 0;
  let maxAbs = 0;
  let zeros = 0;
  let over10 = 0;
  for (const x of r) {
    const d2 = (x - m) ** 2;
    m2 += d2;
    m4 += d2 * d2;
    maxAbs = Math.max(maxAbs, Math.abs(x));
    if (x === 0) zeros++;
    if (Math.abs(x) > 1e-3) over10++;
  }
  m2 /= r.length;
  m4 /= r.length;
  return { kurtosis: m2 > 0 ? m4 / (m2 * m2) : 0, zeroShare: zeros / r.length, maxAbsBps: maxAbs * 1e4, over10Bps: over10 };
}

function assertOneSecondGrid(rows: readonly Row[]) {
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][0] - rows[i - 1][0] !== 1) throw new Error(`price rows are not one second apart at row ${i} (${rows[i - 1][0]} -> ${rows[i][0]})`);
  }
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Every whole-second offset of each fixed batch grid, so no alignment is picked by hand. */
function simulateGrid(rows: readonly Row[], feePips: number, grid: readonly number[]): ArbLoss[][] {
  return grid.map((dt) => Array.from({ length: Number.isInteger(dt) ? dt : 1 }, (_, p) => simulateArbLoss(rows, feePips, dt, p)));
}

/** Seeded control path: ten days of one-second GBM. */
export const GAUSSIAN_CONTROL = { seed: 1, n: 10 * DAY_SEC } as const;

/**
 * The same fixed-grid simulator on a seeded GBM at the given sigma: what the real path would show if its
 * one-second returns were Gaussian. Real path vs this control isolates the shape of the returns from batch timing.
 */
export function gaussianControl(
  sigma: number,
  feePips: number,
  opts: { seed: number; n: number; grid?: readonly number[] },
): OmniAbModel['gaussianControl'] {
  const grid = opts.grid ?? DT_GRID;
  const rows = seededGbm({ seed: opts.seed, sigma, n: opts.n });
  const sims = simulateGrid(rows, feePips, grid);
  const out = grid.map((dt, i) => {
    const loss = mean(sims[i].map((s) => s.lossBpsPerDay));
    return {
      dtSec: dt,
      simLossBpsPerDay: loss,
      simLossUsdPerDayPer1M: loss * 100,
      simPTrade: mean(sims[i].map((s) => s.trades / s.batches)),
      simOverAnalytic: loss / analyticLossBpsPerDay(sigma, feePips, dt),
    };
  });
  const i1 = grid.indexOf(1);
  const i7 = grid.indexOf(7);
  if (i1 < 0 || i7 < 0) throw new Error('gaussianControl: grid needs 1 s and 7 s rows');
  return {
    seed: opts.seed,
    n: opts.n,
    sigmaPerSqrtSec: sigma,
    realizedSigmaPerSqrtSec: sigmaPerSqrtSec(rows),
    rows: out,
    ratio7to1: out[i7].simLossBpsPerDay / out[i1].simLossBpsPerDay,
  };
}

/** An hour whose 1 s loss is under this share of the day's 1 s loss rate is too thin to read a ratio from. */
export const NOISY_HOUR_FLOOR = 0.1;

export function buildModel(
  rows: readonly Row[],
  opts: { feePips: 3000; source: OmniAbModel['source']; grid?: readonly number[]; control?: { seed: number; n: number } },
): OmniAbModel {
  assertOneSecondGrid(rows);
  const grid = opts.grid ?? DT_GRID;
  const sigma = sigmaPerSqrtSec(rows);
  const t0 = rows[0][0];
  const sims = simulateGrid(rows, opts.feePips, grid);
  const out: OmniAbRow[] = grid.map((dt, i) => {
    const analytic = analyticLossBpsPerDay(sigma, opts.feePips, dt);
    const ph = sims[i];
    const loss = mean(ph.map((s) => s.lossBpsPerDay));
    const pooled = ph.flatMap((s) => s.events.map((e) => e.lossFrac)).sort((a, b) => b - a);
    const total = pooled.reduce((a, b) => a + b, 0);
    const top = pooled.slice(0, Math.max(1, Math.round(pooled.length / 100))).reduce((a, b) => a + b, 0);
    return {
      dtSec: dt,
      pTradeAnalytic: pTradeAnalytic(sigma, opts.feePips, dt),
      analyticLossBpsPerDay: analytic,
      simLossBpsPerDay: loss,
      simTradesPerHour: mean(ph.map((s) => s.tradesPerHour)),
      simPTrade: mean(ph.map((s) => s.trades / s.batches)),
      analyticLossUsdPerDayPer1M: analytic * 100,
      simLossUsdPerDayPer1M: loss * 100,
      simLossBpsPerDayRange: { min: Math.min(...ph.map((s) => s.lossBpsPerDay)), max: Math.max(...ph.map((s) => s.lossBpsPerDay)) },
      simPhases: ph.length,
      simTop1PctTradesLossShare: total > 0 ? top / total : 0,
      varianceRatio: varianceRatio(rows, dt),
    };
  });
  const at = (dt: number) => {
    const r = out.find((x) => x.dtSec === dt);
    if (!r) throw new Error(`buildModel: grid has no ${dt} s row`);
    return r;
  };
  const r1 = at(1);
  const r7 = at(7);

  // Attribute each simulated trade to the hour of its batch; each hour's rate uses the batch span inside it.
  const hours = Math.ceil(rows.length / HOUR_SEC);
  const perHour: OmniAbHour[] = [];
  for (let h = 0; h < hours; h++) {
    const from = t0 + h * HOUR_SEC;
    const slice = rows.slice(h * HOUR_SEC, Math.min(rows.length, (h + 1) * HOUR_SEC + 1));
    const losses = sims.map((ph) =>
      mean(
        ph.map((s) => {
          const span = Math.min(HOUR_SEC, s.spanSec - h * HOUR_SEC);
          if (span <= 0) return 0;
          let sum = 0;
          for (const e of s.events) if (e.t > from && e.t <= from + HOUR_SEC) sum += e.lossFrac;
          return (sum * 1e4 * DAY_SEC) / span;
        }),
      ),
    );
    perHour.push({
      fromSec: from,
      sigmaPerSqrtSec: slice.length >= 3 ? sigmaPerSqrtSec(slice) : 0,
      simLossBpsPerDay: losses,
      noisy: false,
    });
  }
  const i1 = grid.indexOf(1);
  const i7 = grid.indexOf(7);
  const floor = NOISY_HOUR_FLOOR * r1.simLossBpsPerDay;
  for (const h of perHour) h.noisy = !(h.simLossBpsPerDay[i1] > 0) || h.simLossBpsPerDay[i1] < floor;
  const ratios = perHour.filter((h) => !h.noisy).map((h) => h.simLossBpsPerDay[i7] / h.simLossBpsPerDay[i1]);
  const sum1 = perHour.reduce((a, h) => a + h.simLossBpsPerDay[i1], 0);
  const sum7 = perHour.reduce((a, h) => a + h.simLossBpsPerDay[i7], 0);
  const ratioSim = r7.simLossBpsPerDay / r1.simLossBpsPerDay;
  const usd = (v: number) => `$${v.toFixed(2)}`;

  return {
    status: 'MODELED',
    source: opts.source,
    window: { fromSec: t0, toSec: rows[rows.length - 1][0] + 1 },
    n: rows.length,
    sigmaPerSqrtSec: sigma,
    returns1s: returnStats(rows),
    feePips: opts.feePips,
    rows: out,
    ratio7to1: { analytic: r7.analyticLossBpsPerDay / r1.analyticLossBpsPerDay, sim: ratioSim },
    headline: {
      fromDtSec: 1,
      toDtSec: 7,
      fromUsdPerDayPer1M: r1.simLossUsdPerDayPer1M,
      toUsdPerDayPer1M: r7.simLossUsdPerDayPer1M,
      ratio: ratioSim,
      text: `${usd(r1.simLossUsdPerDayPer1M)} → ${usd(r7.simLossUsdPerDayPer1M)} per $1M per day, ${ratioSim.toFixed(2)}×`,
    },
    gaussianControl: gaussianControl(sigma, opts.feePips, { ...(opts.control ?? GAUSSIAN_CONTROL), grid }),
    perHour,
    hourlyRatio7to1: {
      lossFloorBpsPerDay: floor,
      hoursNoisy: perHour.filter((h) => h.noisy).length,
      hoursCounted: ratios.length,
      hoursAbove1: ratios.filter((r) => r > 1).length,
      min: ratios.length ? Math.min(...ratios) : null,
      median: median(ratios),
      max: ratios.length ? Math.max(...ratios) : null,
      lossWeighted: sum1 > 0 ? sum7 / sum1 : null,
    },
  };
}

/** mulberry32: small deterministic PRNG for reproducible synthetic paths. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(u: () => number) {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const s = spare;
      spare = null;
      return s;
    }
    let a = 0;
    while (a === 0) a = u();
    const r = Math.sqrt(-2 * Math.log(a));
    const th = 2 * Math.PI * u();
    spare = r * Math.sin(th);
    return r * Math.cos(th);
  };
}

/** Seeded GBM sampled every stepSec seconds (driftless in price: log drift -sigma^2/2). */
export function seededGbm(o: { seed: number; sigma: number; n: number; t0?: number; p0?: number; stepSec?: number }): Row[] {
  const step = o.stepSec ?? 1;
  const g = gaussian(rng(o.seed));
  const sd = o.sigma * Math.sqrt(step);
  const out: Row[] = [];
  let lp = Math.log(o.p0 ?? 1_650e8);
  for (let i = 0; i < o.n; i++) {
    if (i > 0) lp += -0.5 * sd * sd + sd * g();
    out.push([(o.t0 ?? 0) + i * step, Math.exp(lp)]);
  }
  return out;
}

/** GBM observed only at Poisson batch times (exponential gaps, mean meanDtSec): n batches after the start row. */
export function poissonGbmBatches(o: { seed: number; sigma: number; meanDtSec: number; n: number; t0?: number; p0?: number }): Row[] {
  const u = rng(o.seed ^ 0x9e3779b9);
  const g = gaussian(rng(o.seed));
  let t = o.t0 ?? 0;
  let lp = Math.log(o.p0 ?? 1_650e8);
  const out: Row[] = [[t, Math.exp(lp)]];
  for (let i = 0; i < o.n; i++) {
    let a = 0;
    while (a === 0) a = u();
    const tau = -Math.log(a) * o.meanDtSec;
    t += tau;
    lp += -0.5 * o.sigma * o.sigma * tau + o.sigma * Math.sqrt(tau) * g();
    out.push([t, Math.exp(lp)]);
  }
  return out;
}

const sha256 = (s: string) => createHash('sha256').update(s.split('\r\n').join('\n')).digest('hex');

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const dataDir = join(root, 'data');
  const name = readdirSync(dataDir).filter((f) => /^eth-usd-1s-.*\.json$/.test(f) && !f.endsWith('.meta.json')).sort().pop();
  if (!name) throw new Error('no data/eth-usd-1s-*.json - run the fetch first');
  const raw = readFileSync(join(dataDir, name), 'utf8');
  const pricesSha256 = sha256(raw);
  const metaPath = join(dataDir, name.replace(/\.json$/, '.meta.json'));
  if (existsSync(metaPath)) {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { sha256?: string };
    if (meta.sha256 && meta.sha256 !== pricesSha256) throw new Error(`${name}: sha256 ${pricesSha256} does not match its meta (${meta.sha256})`);
  }
  const prices = PricesFile.parse(JSON.parse(raw));
  const model = buildModel(prices.rows, { feePips: FEE_PIPS, source: prices.source });

  const outPath = join(root, 'results', 'omni-ab.json');
  let live: OmniAbResult['live'] = null;
  if (existsSync(outPath)) {
    // Re-running the model keeps a measured live A/B; refuse rather than drop one we cannot read.
    const prevRaw = JSON.parse(readFileSync(outPath, 'utf8')) as { live?: unknown };
    const prev = OmniAbResult.shape.live.safeParse(prevRaw.live ?? null);
    if (!prev.success) throw new Error(`results/omni-ab.json: existing live part does not validate, not overwriting: ${prev.error.message}`);
    live = prev.data;
  }
  let gitSha = 'unknown';
  try { gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim(); } catch { /* not a checkout */ }
  const modelSrc = 'apps/bench/src/model/lvr.ts';
  const out = OmniAbResult.parse({
    schema: 'gemel.omniab/1',
    generatedAt: new Date().toISOString(),
    gitSha,
    inputs: {
      prices: `data/${name}`,
      pricesSha256,
      modelSource: modelSrc,
      modelSha256: sha256(readFileSync(join(root, modelSrc), 'utf8')),
      gitShaMeaning: 'repository HEAD when this file was generated; modelSha256 pins the exact model source',
      definition:
        'LP loss = arbitrage profit marked at the reference price, per trade over the LP curve value, scaled to one day. ' +
        'analytic = the Poisson-arrival closed form of Milionis-Moallemi-Roughgarden 2023 (GBM at the measured sigma, batches ' +
        'arriving as a Poisson process with mean gap dt). ' +
        'sim = constant-product pool, 0.30% fee on input kept beside the curve, trading on a FIXED batch grid every dt seconds ' +
        'on the real 1 s path, averaged over every whole-second offset of the grid. ' +
        'gaussianControl = the same fixed-grid simulator on a seeded GBM at the realized sigma; real sim vs control isolates the ' +
        'shape of the real returns (fat tails) from batch timing. ' +
        'All three are MODELED; live is filled by the on-chain A/B run.',
    },
    model,
    live,
  });
  mkdirSync(join(root, 'results'), { recursive: true });
  writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n');

  const f = (v: number, d: number) => v.toFixed(d).padStart(10);
  const rs = model.returns1s;
  console.log(`omni-ab model: ${model.n} rows of ${model.source}, sigma ${model.sigmaPerSqrtSec.toExponential(3)} per sqrt(s), fee ${model.feePips} pips`);
  console.log(`1 s returns: kurtosis ${rs.kurtosis.toFixed(1)}, unchanged ${(rs.zeroShare * 100).toFixed(1)}%, max ${rs.maxAbsBps.toFixed(1)} bps, ${rs.over10Bps} moves over 10 bps`);
  console.log('    dt pTrade(an) pTrade(sim) bps/d(an) bps/d(sim)    sim min    sim max $/d/1M(an) $/d/1M(sim)  trades/h  top1%    VR(dt)');
  for (const r of model.rows) {
    console.log(
      `${String(r.dtSec).padStart(6)}${f(r.pTradeAnalytic, 4)}${f(r.simPTrade, 4)}${f(r.analyticLossBpsPerDay, 4)}${f(r.simLossBpsPerDay, 4)}` +
        `${f(r.simLossBpsPerDayRange.min, 4)}${f(r.simLossBpsPerDayRange.max, 4)}${f(r.analyticLossUsdPerDayPer1M, 2)}${f(r.simLossUsdPerDayPer1M, 2)}` +
        `${f(r.simTradesPerHour, 1)}${f(r.simTop1PctTradesLossShare, 3)}${f(r.varianceRatio, 3)}`,
    );
  }
  const h = model.hourlyRatio7to1;
  const gc = model.gaussianControl;
  console.log(`gaussian control (seed ${gc.seed}, ${gc.n} s, sigma ${gc.realizedSigmaPerSqrtSec.toExponential(3)}): sim/analytic ${gc.rows.map((r) => r.simOverAnalytic.toFixed(3)).join(' ')}`);
  console.log(`ratio 7 s / 1 s: analytic ${model.ratio7to1.analytic.toFixed(3)}, gaussian control ${gc.ratio7to1.toFixed(3)}, real sim ${model.ratio7to1.sim.toFixed(3)}`);
  console.log(`headline: ${model.headline.text}`);
  console.log(
    `hourly sim ratio 7/1: ${h.hoursAbove1}/${h.hoursCounted} hours above 1 (${h.hoursNoisy} noisy under ${h.lossFloorBpsPerDay.toFixed(4)} bps/d), ` +
      `min ${h.min?.toFixed(2)}, median ${h.median?.toFixed(2)}, max ${h.max?.toFixed(2)}, loss-weighted ${h.lossWeighted?.toFixed(2)}`,
  );
  console.log(`wrote results/omni-ab.json (live ${live ? 'kept' : 'null'})`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
