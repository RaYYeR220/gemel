import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ReplayLedger,
  ReplayResult,
  arbSize,
  clear,
  type PricesFile,
  type TapeFile,
  type TapeTrade,
} from '@gemel/sdk';
import { MIN_BUY_IN, SCALE_DIV, SCALE_DIV_FALLBACK, prepare } from '../src/replay/prepare.ts';
import {
  compare,
  costBps,
  cowOf,
  gapBps,
  gapOf,
  gemelRun,
  modelGemel,
  timeWeighted,
  type GemelRun,
  type Pair,
} from '../src/replay/score.ts';

const T0 = 1_796_238_000;
// √(1700 USDC per ETH in raw units)·2^96 = √(1.7e-9)·2^96.
const SQRT_1700 = 3266660832758044566413312n;
const Q96 = 2n ** 96n;
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;

const prices = (p: number, from = T0, n = 60): PricesFile => ({
  schema: 'gemel.prices1s/1',
  source: 'binance:ETHUSDT:1s',
  rows: Array.from({ length: n }, (_, k) => [from + k, Math.round(p * 1e8)] as [number, number]),
});

const trade = (
  ts: number,
  side: 'buy' | 'sell',
  amountIn: bigint,
  chain: 'base' | 'unichain' = 'base',
  liquidity = E18,
): TapeTrade => ({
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
  liquidity: liquidity.toString(),
  sqrtPriceX96: SQRT_1700.toString(),
});

const tape = (trades: TapeTrade[]): TapeFile => ({
  schema: 'gemel.tape/1',
  window: { fromSec: T0, toSec: T0 + 60 },
  sources: [],
  trades,
});

const p = (base: bigint, quote: bigint) => ({ base: base.toString(), quote: quote.toString() });

/** A ledger with Gemel at 20 ETH / 34,000 USDC and one control of two 10 / 17,000 pools, nothing traded. */
function ledger(o: Partial<ReplayLedger> = {}): ReplayLedger {
  const g = p(20n * E18, 34_000n * E6);
  const c = p(10n * E18, 17_000n * E6);
  return {
    schema: 'gemel.replay-ledger/2',
    depth: 'test',
    window: { fromSec: T0, toSec: T0 + 40 },
    scaleDiv: 100,
    gemel: { feePips: 3000, seed: g, start: g, end: g, totalShares: '1', batches: 0, inventoryMoves: 0, drainBlocks: 0 },
    checks: {},
    n: { orders: 0, arbs: 0, reserves: 0 },
    controls: [{ label: 'even-30bps', feePips: 3000, tickSpacing: 60, liquidity: ['1', '1'], deposited: [c, c], withdrawn: [c, c], arbsUnprofitable: 0 }],
    orders: [],
    arbs: [],
    reserves: [],
    ...o,
  };
}

const order = (
  side: 'buy' | 'sell',
  amountIn: bigint,
  gemelOut: bigint,
  controlOut: bigint,
  placedSec = T0 + 5,
  pre = SQRT_1700,
) => ({
  i: 0,
  chain: 0 as const,
  side,
  amountIn: amountIn.toString(),
  placedSec,
  gemel: { id: 1, amountOut: gemelOut.toString(), filledSec: placedSec + 1, outcome: 'filled' as const },
  control: { amountOut: [controlOut.toString()], preSqrtPriceX96: [pre.toString()] },
});

/** A Gemel run with fixed fills and a fixed price. */
const run = (out: bigint[], mid: number, start: Pair = { base: 20n * E18, quote: 34_000n * E6 }, end = start): GemelRun => ({
  source: 'contracts',
  feePips: 3000,
  out,
  midAt: () => mid,
  start,
  end,
  batches: [],
});

describe('replay prepare', () => {
  it('prepare_scalesAndCountsDropped: a $5 trade at 1/100 is dropped and counted with its volume', () => {
    const input = prepare(
      tape([
        trade(T0 + 1, 'buy', 5_000_000n), // $5 -> 0.05 USDC, under the 0.1 USDC minimum
        trade(T0 + 1, 'buy', 500_000_000n), // $500
        trade(T0 + 2, 'sell', E18, 'unichain'), // 1 ETH = $1,700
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
    const base = (E18 * Q96) / SQRT_1700;
    const quote = (E18 * SQRT_1700) / Q96;
    const even = (v: bigint) => v - (v % 2n);
    expect(input.gemelReserves).toEqual({ base: even((2n * base) / 100n).toString(), quote: even((2n * quote) / 100n).toString() });
    expect(BigInt(input.controlReserves.base) * 2n).toBe(BigInt(input.gemelReserves.base));
    expect(input.depths.map((d) => d.label)).toEqual(['first-swap', 'median', 'median-tenth']);
  });

  it('prepare_controlsSplitTheDepth: four controls per level, even and depth-proportional, at 0.30% and 0.05%', () => {
    // Base holds three times Unichain's liquidity.
    const input = prepare(
      tape([trade(T0 + 1, 'buy', 500_000_000n, 'base', 3n * E18), trade(T0 + 2, 'sell', E18, 'unichain', E18)]),
      prices(1700),
    );
    expect(input.depthSplit.baseShare).toBeCloseTo(0.75, 9);
    for (const d of input.depths) {
      expect(d.controls.map((c) => [c.label, c.feePips, c.tickSpacing])).toEqual([
        ['even-30bps', 3000, 60],
        ['depth-30bps', 3000, 60],
        ['even-5bps', 500, 10],
        ['depth-5bps', 500, 10],
      ]);
      for (const c of d.controls) {
        // The two pools hold exactly Gemel's depth between them.
        expect(BigInt(c.reserves[0].base) + BigInt(c.reserves[1].base)).toBe(BigInt(d.gemelReserves.base));
        expect(BigInt(c.reserves[0].quote) + BigInt(c.reserves[1].quote)).toBe(BigInt(d.gemelReserves.quote));
        const share = Number(BigInt(c.reserves[0].base)) / Number(BigInt(d.gemelReserves.base));
        expect(share).toBeCloseTo(c.split === 'even' ? 0.5 : 0.75, 8);
      }
    }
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
  it('score_costSign: a buy filled at 101 against 100 costs +100 bps, a sell at 99 too', () => {
    expect(costBps('buy', 101, 100)).toBeCloseTo(100, 9);
    expect(costBps('sell', 99, 100)).toBeCloseTo(100, 9);
    expect(costBps('sell', 101, 100)).toBeCloseTo(-100, 9);
    const l = ledger({ orders: [order('buy', 101n * E6, E18, E18 / 2n)] });
    const c = compare(l, run([E18], 100), 0, prices(100));
    expect(c.vsRef.gemel.mean).toBeCloseTo(100, 6);
    expect(c.vsRef.gemel.median).toBeCloseTo(100, 6);
    // 101 USDC for half an ETH: 202 per ETH against 100.
    expect(c.vsRef.control.mean).toBeCloseTo(10_200, 6);
    expect(c.costVsOwnMid.gemel.mean).toBeCloseTo(100, 6);
    expect(c.waits).toEqual([1]);

    const s = compare(ledger({ orders: [order('sell', E18, 99n * E6, 100n * E6)] }), run([99n * E6], 100), 0, prices(100));
    expect(s.vsRef.gemel.mean).toBeCloseTo(100, 6);
    expect(s.vsRef.control.mean).toBeCloseTo(0, 6);
  });

  it('score_costWeights: the mean weights by USD notional, refunds are counted not priced', () => {
    const big = order('buy', 300n * E6, 3n * E18, 3n * E18); // at 100: 0 bps
    const small = order('buy', 101n * E6, E18, E18); // +100 bps
    const refunded = { ...order('buy', 50n * E6, 0n, E18 / 10n), gemel: { id: 3, amountOut: '0', filledSec: T0 + 40, outcome: 'refunded' as const } };
    const c = compare(ledger({ orders: [big, small, refunded] }), run([3n * E18, E18, 0n], 100), 0, prices(100));
    expect(c.vsRef.gemel.mean).toBeCloseTo((101 * 100) / 401, 6);
    expect(c.vsRef.gemel.n).toBe(2);
    expect(c.vsRef.control.n).toBe(2);
  });

  it("score_symmetricMid: every control order of a second on a chain is priced from that second's opening price", () => {
    // Two buys on Base in one second; the second one lands after the first moved the pool up 1%.
    const moved = BigInt(Math.round(Number(SQRT_1700) * Math.sqrt(1.01)));
    const first = order('buy', 1700n * E6, E18, E18, T0 + 5, SQRT_1700);
    const second = order('buy', 1700n * E6, E18, E18, T0 + 5, moved);
    const c = compare(ledger({ orders: [first, second] }), run([E18, E18], 1700), 0, prices(1700));
    // Both filled at 1,700 against the 1,700 the second opened at: 0 bps, not -99 bps for the second.
    // (SQRT_1700 is 1,700 to about 1e-8.)
    expect(c.costVsOwnMid.control.mean).toBeCloseTo(0, 3);
    expect(c.costVsOwnMid.control.p90).toBeCloseTo(0, 3);
    // An order in the next second is priced from where the pool then stood.
    const later = order('buy', 1717n * E6, E18, E18, T0 + 6, moved);
    const d = compare(ledger({ orders: [first, later] }), run([E18, E18], 1700), 0, prices(1700));
    expect(d.costVsOwnMid.control.median).toBeCloseTo(0, 3);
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
    const row = (sec: number, s: bigint) => ({
      sec,
      gemel: ['1', '1'] as [string, string],
      controlSqrtPriceX96: [[s.toString(), SQRT_1700.toString()]] as [string, string][],
    });
    expect(gapBps(s2, SQRT_1700)).toBeCloseTo(30, 6);
    const g = gapOf(ledger({ reserves: [row(T0 + 10, s1), row(T0 + 20, s2)] }), 0);
    expect(g.mean).toBeCloseTo(17.5, 6);
    expect(g.p95).toBeCloseTo(30, 6);
  });

  it('score_hodlPnl: no trades -> 0 bps for both, no arbitrage, no gap', () => {
    const c = compare(ledger(), run([], 1700), 0, prices(1700));
    expect(c.lp.gemelPnlVsHoldBps).toBe(0);
    expect(c.lp.controlPnlVsHoldBps).toBe(0);
    expect(c.lp.controlArbProfitQuote).toBe(0);
    expect(c.gap.controlTwBps).toBe(0);
    expect(c.vsRef.gemel.n).toBe(0);
  });

  it('score_lpAndArb: arbitrage profit is what the control LP gives up, in bps of its value', () => {
    const c = p(10n * E18, 17_000n * E6);
    const after = p(10n * E18, 16_983n * E6);
    const l = ledger({
      controls: [{ label: 'even-30bps', feePips: 3000, tickSpacing: 60, liquidity: ['1', '1'], deposited: [c, c], withdrawn: [after, c], arbsUnprofitable: 0 }],
      arbs: [
        { control: 0, sec: T0 + 3, cheap: 0, baseSize: '1', quoteIn: (100n * E6).toString(), quoteOut: (117n * E6).toString() },
        // Another control's arbitrage is not this one's.
        { control: 1, sec: T0 + 3, cheap: 0, baseSize: '1', quoteIn: '1', quoteOut: (1000n * E6).toString() },
      ],
    });
    const r = compare(l, run([], 1700), 0, prices(1700));
    expect(r.arbs).toBe(1);
    expect(r.lp.controlArbProfitQuote).toBeCloseTo(17, 9);
    expect(r.lp.controlArbLossBpsOfTvl).toBeCloseTo((17 / 68_000) * 1e4, 9);
    expect(r.lp.controlPnlVsHoldBps).toBeCloseTo((-17 / 68_000) * 1e4, 9);
  });

  it('score_cow: matched volume is twice the smaller side of each batch; the fee forgone is the fee on it', () => {
    // 100 USDC of buys against 0.05 ETH of sells at 1,000: 50 USDC each way matched, of 150 in all.
    const r: GemelRun = {
      ...run([], 1000),
      batches: [{ sec: T0, buyQuoteIn: 100n * E6, sellBaseIn: E18 / 20n, price: 1000e6 / 1e18 }],
    };
    const c = cowOf(r, 10_000);
    expect(c.matchedVolumeUsd).toBeCloseTo(100, 9);
    expect(c.totalVolumeUsd).toBeCloseTo(150, 9);
    expect(c.matchedVolumeShare).toBeCloseTo(2 / 3, 12);
    expect(c.lpFeeForgoneUsd).toBeCloseTo(0.3, 12);
    expect(c.lpFeeForgoneBpsOfTvl).toBeCloseTo(0.3, 12);
  });

  it('gemel_modelMatchesClear: the batches of a ledger are cleared with the exact formula, in fill order', () => {
    const buy = { isBuy: true, amountIn: 1700n * E6, minOut: 0n };
    const sell = { isBuy: false, amountIn: E18 / 2n, minOut: 0n };
    const rb = 20n * E18;
    const rq = 34_000n * E6;
    const c1 = clear([buy, sell], rb, rq, 3000);
    const c2 = clear([buy], rb + c1.ammBaseDelta, rq + c1.ammQuoteDelta, 3000);
    const o = (side: 'buy' | 'sell', amountIn: bigint, out: bigint, filledSec: number) => ({
      ...order(side, amountIn, out, 1n, filledSec - 1),
      gemel: { id: 1, amountOut: out.toString(), filledSec, outcome: 'filled' as const },
    });
    const l = ledger({
      orders: [
        o('buy', buy.amountIn, c1.amountOut[0], T0 + 2),
        o('sell', sell.amountIn, c1.amountOut[1], T0 + 2),
        o('buy', buy.amountIn, c2.amountOut[0], T0 + 3),
      ],
      gemel: {
        ...ledger().gemel,
        end: p(rb + c1.ammBaseDelta + c2.ammBaseDelta, rq + c1.ammQuoteDelta + c2.ammQuoteDelta),
      },
    });
    const r = gemelRun(l);
    expect(r.out).toEqual([c1.amountOut[0], c1.amountOut[1], c2.amountOut[0]]);
    expect(r.batches.length).toBe(2);
    // Before the first batch the mid is the starting price; after it, the price the first batch left.
    expect(r.midAt(T0 + 1)).toBeCloseTo(1700, 9);
    expect(Math.abs(r.midAt(T0 + 2) - 1700)).toBeGreaterThan(1e-6);
    // A ledger that disagrees with the formula is refused.
    const bad = ledger({ ...l, orders: [{ ...l.orders[0], gemel: { ...l.orders[0].gemel, amountOut: '1' } }, ...l.orders.slice(1)] });
    expect(() => gemelRun(bad)).toThrow(/formula/);
    // The same batches at 0.05% are a model, and pay buyers more.
    const m = modelGemel(l, 500);
    expect(m.source).toBe('modeled');
    expect(m.out[0]).toBeGreaterThan(r.out[0]);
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
  const resultPath = fileURLToPath(new URL('../../../results/replay.json', import.meta.url));
  const ledgerPath = fileURLToPath(new URL('../../../results/raw/replay-ledger.json', import.meta.url));

  it.skipIf(!existsSync(ledgerPath))('replay_formulaReproducesTheContracts: every Gemel fill of the pinned run, to the unit', () => {
    const l = ReplayLedger.parse(JSON.parse(readFileSync(ledgerPath, 'utf8')));
    expect(() => gemelRun(l)).not.toThrow();
    expect(l.orders.length).toBeGreaterThanOrEqual(1500);
  });

  it.skipIf(!existsSync(resultPath))('replay_result: validates, meets the pre-registered target, labels the model', () => {
    const r = ReplayResult.parse(JSON.parse(readFileSync(resultPath, 'utf8')));
    expect(r.n.replayed).toBeGreaterThanOrEqual(1500);
    expect(r.gap.controlTwBps).toBeGreaterThan(0);
    expect(r.scenarios.length).toBe(12);
    for (const s of r.scenarios) expect(s.gemelSource).toBe(s.feePips === 3000 ? 'contracts' : 'modeled');
    expect(Object.keys(r.claims).sort()).toEqual(['arbitrage', 'gap', 'latency', 'lp', 'traderCost']);
    expect(r.claims.traderCost).toMatch(/MODELED/);
    expect(r.claims.traderCost).toMatch(/Nothing here says Gemel at 0.30% is cheaper than today's real pools/);
    // A level counts as Gemel's edge in the claim only where both mid definitions agree.
    for (const s of r.scenarios.filter((x) => x.feePips === 3000 && x.control.split === 'depth')) {
      const start = s.costVsOwnMidBps.control.mean - s.costVsOwnMidBps.gemel.mean;
      const perTrade = s.controlCostVsPreTradeBps.mean - s.costVsOwnMidBps.gemel.mean;
      if (Math.sign(start) !== Math.sign(perTrade)) expect(r.claims.traderCost).toContain(`At the ${s.depth} level the edge is definition-sensitive`);
    }
    expect(r.controlWins.length).toBeGreaterThan(0);
    // The swaps left out below the hook's minimum are disclosed with their count and share of volume.
    expect(r.notes?.[0]).toContain(
      `${r.n.dropped.toLocaleString('en-US')} of the tape's ${(r.n.replayed + r.n.dropped).toLocaleString('en-US')} swaps`,
    );
    expect(r.notes?.[0]).toContain(`${(r.n.droppedVolumeShare * 100).toFixed(3)}% of the tape's volume`);
    // Written from a clean tree: the recorded commit holds the code that produced it.
    expect(r.inputs.gitDirty).toBe(false);
  });
});
