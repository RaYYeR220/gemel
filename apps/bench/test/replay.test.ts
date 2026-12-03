import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ReplayResult, arbSize, type PricesFile, type ReplayLedger, type TapeFile, type TapeTrade } from '@gemel/sdk';
import { MIN_BUY_IN, SCALE_DIV, SCALE_DIV_FALLBACK, prepare } from '../src/replay/prepare.ts';
import { costBps, gapBps, score, scoreGap, timeWeighted } from '../src/replay/score.ts';

const T0 = 1_796_238_000;
// √(1700 USDC per ETH in raw units)·2^96 = √(1.7e-9)·2^96.
const SQRT_1700 = 3266660832758044566413312n;
const Q96 = 2n ** 96n;

const prices = (p: number, from = T0, n = 60): PricesFile => ({
  schema: 'gemel.prices1s/1',
  source: 'binance:ETHUSDT:1s',
  rows: Array.from({ length: n }, (_, k) => [from + k, Math.round(p * 1e8)] as [number, number]),
});

const trade = (ts: number, side: 'buy' | 'sell', amountIn: bigint, chain: 'base' | 'unichain' = 'base'): TapeTrade => ({
  chain,
  source: chain === 'base' ? 'base-v3-500' : 'uni-v4-500',
  ts,
  block: ts,
  logIndex: 0,
  tx: '0x00',
  side,
  amountIn: amountIn.toString(),
  amountOut: '1',
  postPriceE8: 170_000_000_000,
  liquidity: '1000000000000000000',
  sqrtPriceX96: SQRT_1700.toString(),
});

const tape = (trades: TapeTrade[]): TapeFile => ({
  schema: 'gemel.tape/1',
  window: { fromSec: T0, toSec: T0 + 60 },
  sources: [],
  trades,
});

/** A ledger with Gemel and the control each holding `base`/`quote`, nothing traded. */
function ledger(o: Partial<ReplayLedger> = {}): ReplayLedger {
  const p = (base: bigint, quote: bigint) => ({ base: base.toString(), quote: quote.toString() });
  const g = p(20n * 10n ** 18n, 34_000n * 10n ** 6n);
  const c = p(10n * 10n ** 18n, 17_000n * 10n ** 6n);
  return {
    schema: 'gemel.replay-ledger/1',
    depth: 'test',
    window: { fromSec: T0, toSec: T0 + 40 },
    scaleDiv: 100,
    feePips: 3000,
    gemel: { seed: g, start: g, end: g, totalShares: '1', batches: 0, inventoryMoves: 0, drainBlocks: 0 },
    control: { liquidity: ['1', '1'], deposited: [c, c], withdrawn: [c, c], arbsUnprofitable: 0 },
    checks: {},
    n: { orders: 0, arbs: 0, reserves: 0 },
    orders: [],
    arbs: [],
    reserves: [],
    ...o,
  };
}

describe('replay prepare', () => {
  it('prepare_scalesAndCountsDropped: a $5 trade at 1/100 is dropped and counted with its volume', () => {
    const input = prepare(
      tape([
        trade(T0 + 1, 'buy', 5_000_000n), // $5 -> 0.05 USDC, under the 0.1 USDC minimum
        trade(T0 + 1, 'buy', 500_000_000n), // $500
        trade(T0 + 2, 'sell', 10n ** 18n, 'unichain'), // 1 ETH = $1,700
      ]),
      prices(1700),
    );
    expect(input.scaleDiv).toBe(SCALE_DIV);
    expect(input.scaleFallback).toBe(false);
    expect(input.dropped.n).toBe(1);
    expect(input.dropped.volumeShare).toBeCloseTo(5 / (5 + 500 + 1700), 12);
    expect(input.flat.amountIn).toEqual(['5000000', (10n ** 16n).toString()]);
    expect(input.flat.isBuy).toEqual([true, false]);
    expect(input.flat.chain).toEqual([0, 1]);
    expect(input.flat.i).toEqual([1, 2]);
    expect(input.seconds).toEqual([
      { t: T0 + 1, orders: [{ i: 1, chain: 0, side: 'buy', amountIn: '5000000' }] },
      { t: T0 + 2, orders: [{ i: 2, chain: 1, side: 'sell', amountIn: (10n ** 16n).toString() }] },
    ]);
    // Depth: L·2^96/√P and L·√P/2^96 of the first swap of each source, scaled, even.
    const base = (10n ** 18n * Q96) / SQRT_1700;
    const quote = (10n ** 18n * SQRT_1700) / Q96;
    const even = (v: bigint) => v - (v % 2n);
    expect(input.gemelReserves).toEqual({ base: even((2n * base) / 100n).toString(), quote: even((2n * quote) / 100n).toString() });
    expect(BigInt(input.controlReserves.base) * 2n).toBe(BigInt(input.gemelReserves.base));
    expect(input.depths.map((d) => d.label)).toEqual(['first-swap', 'median', 'median-tenth']);
  });

  it('prepare_fallsBackWhenTooMuchIsDropped: over 5% of volume under the minimum -> 1/10', () => {
    const input = prepare(tape([trade(T0 + 1, 'buy', 5_000_000n), trade(T0 + 2, 'buy', 50_000_000n)]), prices(1700));
    expect(input.scaleDiv).toBe(SCALE_DIV_FALLBACK);
    expect(input.scaleFallback).toBe(true);
    expect(input.dropped.n).toBe(0);
    expect(BigInt(input.flat.amountIn[0])).toBeGreaterThanOrEqual(MIN_BUY_IN);
  });
});

describe('replay score', () => {
  const order = (side: 'buy' | 'sell', amountIn: bigint, gemelOut: bigint, controlOut: bigint, placedSec = T0 + 5) => ({
    i: 0,
    chain: 0 as const,
    side,
    amountIn: amountIn.toString(),
    placedSec,
    gemel: { id: 1, amountOut: gemelOut.toString(), filledSec: placedSec + 1, outcome: 'filled' as const },
    control: { amountOut: controlOut.toString(), preSqrtPriceX96: SQRT_1700.toString() },
  });

  it('score_costSign: a buy filled at 101 against 100 costs +100 bps, a sell at 99 too', () => {
    expect(costBps('buy', 101, 100)).toBeCloseTo(100, 9);
    expect(costBps('sell', 99, 100)).toBeCloseTo(100, 9);
    expect(costBps('sell', 101, 100)).toBeCloseTo(-100, 9);
    const r = score(
      ledger({ orders: [order('buy', 101n * 10n ** 6n, 10n ** 18n, 10n ** 18n / 2n)] }),
      prices(100, T0, 60),
    );
    expect(r.traderCostBps.gemel.mean).toBeCloseTo(100, 6);
    expect(r.traderCostBps.gemel.median).toBeCloseTo(100, 6);
    // 101 USDC for half an ETH: 202 per ETH against 100.
    expect(r.traderCostBps.control.mean).toBeCloseTo(10_200, 6);
    expect(r.n.gemelFilled).toBe(1);
    expect(r.latencyBlocks.gemel.mean).toBe(1);

    const s = score(ledger({ orders: [order('sell', 10n ** 18n, 99n * 10n ** 6n, 100n * 10n ** 6n)] }), prices(100, T0, 60));
    expect(s.traderCostBps.gemel.mean).toBeCloseTo(100, 6);
    expect(s.traderCostBps.control.mean).toBeCloseTo(0, 6);
  });

  it('score_costWeights: the mean weights by USD notional, refunds are counted not priced', () => {
    const big = order('buy', 300n * 10n ** 6n, 3n * 10n ** 18n, 3n * 10n ** 18n); // at 100: 0 bps
    const small = order('buy', 101n * 10n ** 6n, 10n ** 18n, 10n ** 18n); // +100 bps
    const refunded = { ...order('buy', 50n * 10n ** 6n, 0n, 10n ** 17n), gemel: { id: 3, amountOut: '0', filledSec: T0 + 40, outcome: 'refunded' as const } };
    const r = score(ledger({ orders: [big, small, refunded] }), prices(100, T0, 60));
    expect(r.traderCostBps.gemel.mean).toBeCloseTo((101 * 100) / 401, 6);
    expect(r.traderCostBps.gemel.n).toBe(2);
    expect(r.traderCostBps.control.n).toBe(2);
    expect(r.n.gemelRefunded).toBe(1);
  });

  it('score_twGap: a known two-step series', () => {
    // 0 for 10 s, 10 bps for 10 s, 30 bps for 20 s.
    const tw = timeWeighted([{ sec: 10, v: 10 }, { sec: 20, v: 30 }], 0, 40);
    expect(tw.mean).toBeCloseTo((10 * 10 + 30 * 20) / 40, 12);
    expect(tw.p95).toBe(30);
    expect(tw.max).toBe(30);
    // A later point at the same second replaces the earlier one.
    expect(timeWeighted([{ sec: 10, v: 50 }, { sec: 10, v: 10 }, { sec: 20, v: 30 }], 0, 40).mean).toBeCloseTo(17.5, 12);

    // The same series from control pool prices: √P ratio e^(g/2) gives a gap of g in log price.
    const s1 = BigInt(Math.round(Number(SQRT_1700) * Math.exp(10 / 2e4)));
    const s2 = BigInt(Math.round(Number(SQRT_1700) * Math.exp(30 / 2e4)));
    const row = (sec: number, s: bigint) => ({ sec, gemel: ['1', '1'] as [string, string], controlSqrtPriceX96: [s.toString(), SQRT_1700.toString()] as [string, string] });
    expect(gapBps(s2, SQRT_1700)).toBeCloseTo(30, 6);
    const g = scoreGap(ledger({ reserves: [row(T0 + 10, s1), row(T0 + 20, s2)] }));
    expect(g.controlTwBps).toBeCloseTo(17.5, 6);
    expect(g.controlP95Bps).toBeCloseTo(30, 6);
    expect(g.gemelBps).toBe(0);
  });

  it('score_hodlPnl: no trades -> 0 bps for both, no arbitrage, no gap', () => {
    const r = score(ledger(), prices(1700, T0, 60));
    expect(r.lp.gemelPnlVsHoldBps).toBe(0);
    expect(r.lp.controlPnlVsHoldBps).toBe(0);
    expect(r.lp.controlArbProfitQuote).toBe(0);
    expect(r.gap.controlTwBps).toBe(0);
    expect(r.n.replayed).toBe(0);
  });

  it('score_lpAndArb: arbitrage profit is what the control LP gives up, in bps of its value', () => {
    const c = { base: (10n * 10n ** 18n).toString(), quote: (17_000n * 10n ** 6n).toString() };
    const after = { base: (10n * 10n ** 18n).toString(), quote: (16_983n * 10n ** 6n).toString() };
    const r = score(
      ledger({
        control: { liquidity: ['1', '1'], deposited: [c, c], withdrawn: [after, c], arbsUnprofitable: 0 },
        arbs: [{ sec: T0 + 3, cheap: 0, baseSize: '1', quoteIn: (100n * 10n ** 6n).toString(), quoteOut: (117n * 10n ** 6n).toString() }],
      }),
      prices(1700, T0, 60),
    );
    expect(r.lp.controlArbProfitQuote).toBeCloseTo(17, 9);
    expect(r.lp.controlArbLossBpsOfTvl).toBeCloseTo((17 / 68_000) * 1e4, 9);
    expect(r.lp.controlPnlVsHoldBps).toBeCloseTo((-17 / 68_000) * 1e4, 9);
  });
});

describe('arb math', () => {
  it('arb_parityWithSolidity: arbSize equals every vector ArbMath.sol wrote', () => {
    const v: { cases: { lCheap: string; xCheap: string; lRich: string; xRich: string; feePips: number; baseOut: string }[]; count: number } =
      JSON.parse(readFileSync(fileURLToPath(new URL('../../../packages/sdk/test/fixtures/arb-vectors.json', import.meta.url)), 'utf8'));
    expect(v.cases.length).toBe(v.count);
    expect(v.count).toBe(200);
    let zeros = 0;
    for (const c of v.cases) {
      const out = arbSize(BigInt(c.lCheap), BigInt(c.xCheap), BigInt(c.lRich), BigInt(c.xRich), c.feePips);
      expect(out).toBe(BigInt(c.baseOut));
      if (out === 0n) zeros++;
    }
    expect(zeros).toBeGreaterThan(0);
    expect(zeros).toBeLessThan(200);
  });
});

describe('replay result', () => {
  const path = fileURLToPath(new URL('../../../results/replay.json', import.meta.url));
  it.skipIf(!existsSync(path))('replay_result: validates and meets the pre-registered target', () => {
    const r = ReplayResult.parse(JSON.parse(readFileSync(path, 'utf8')));
    expect(r.n.replayed).toBeGreaterThanOrEqual(1500);
    expect(r.gap.controlTwBps).toBeGreaterThan(0);
  });
});
