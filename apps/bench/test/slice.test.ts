import { describe, expect, it } from 'vitest';
import { ControlSliceResult, Q96, type ControlSlicePair } from '@gemel/sdk';
import { costBps, judgeGemelPair, notionalGap, pairLegs, summarize } from '../src/control/slice.ts';

const PRICE = (Q96 * 1737n * 10n ** 6n) / 10n ** 18n;
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as `0x${string}`;

const pair = (index: number, over: Partial<ControlSlicePair['control']> = {}): ControlSlicePair => ({
  index,
  controlSellBaseIn: '172711',
  sizes: { buyQuoteIn: '300000', sellBaseIn: '172711', refPriceX96: PRICE.toString(), gemelBuyBaseOut: '1', gemelSellQuoteOut: '1', controlBuyBaseOut: '1', controlSellQuoteOut: '1' },
  gemel: { base: { orderId: '1', originTx: H(1), settleTx: H(2), latencyMs: 3000 }, uni: { orderId: '2', originTx: H(3), settleTx: H(4), latencyMs: 4000 }, batchId: '5', priceX96: PRICE.toString(), costBps: [30, 31] },
  control: { baseTx: H(5), uniTx: H(6), costBps: [300, 310], gapBpsAfter: 560, arb: { txs: [H(7), H(8)], profitQuote: '1000', gapBpsAfter: 59 }, ...over },
});

describe('control slice', () => {
  it('slice_pairsOpposite: one buy on Base, one sell on Unichain, notionals within 0.5%', () => {
    for (const p of [PRICE, PRICE * 3n / 2n, PRICE / 7n]) {
      const l = pairLegs(300_000n, p);
      expect([l.buy.side, l.sell.side]).toEqual(['buy', 'sell']);
      expect([l.buy.chain, l.sell.chain]).toEqual(['base', 'unichain']);
      expect(notionalGap(l)).toBeLessThan(0.005);
    }
  });

  it('slice_discardsWhenPricesDiffer: hooks with different prices (or batches) cannot stand, equal ones can', () => {
    const a = { lastBatchId: 9n, lastPriceX96: PRICE };
    expect(judgeGemelPair(a, a)).toBeNull();
    expect(judgeGemelPair(a, { ...a, lastPriceX96: PRICE + 1n })).toMatch(/price/);
    expect(judgeGemelPair(a, { ...a, lastBatchId: 8n })).toMatch(/batch/);
    const kept = [pair(0), pair(2)];
    const s = summarize(kept, [{ index: 1, reason: 'hooks disagree' }]);
    expect(s.discardedPairs).toBe(1);
    expect(s.keptPairs).toBe(2);
    expect(s.gemelGapBps).toBe(0);
    expect(s.lpArbLossQuote).toBe('2000');
    expect(s.controlGapBpsMean).toBe(560);
  });

  it('costBps: positive against the trader on both sides, zero at the mid', () => {
    expect(costBps('buy', PRICE, 300_000n, (300_000n * Q96) / PRICE)).toBeCloseTo(0, 3);
    // Paying 1% more per base than the mid is a 100 bps cost; selling 1% under is too.
    expect(costBps('buy', PRICE, 303_000n, (300_000n * Q96) / PRICE)).toBeCloseTo(100, 1);
    expect(costBps('sell', PRICE, 1_000_000_000_000_000n, (990_000_000_000_000n * PRICE) / Q96)).toBeCloseTo(100, 1);
    expect(costBps('sell', PRICE, 1_000_000_000_000_000n, (1_010_000_000_000_000n * PRICE) / Q96)).toBeCloseTo(-100, 1);
  });

  it('result schema: strict, validates a kept pair, refuses stray fields', () => {
    const base = { schema: 'gemel.controlslice/1', generatedAt: 'now', gitSha: 'x', inputs: {}, notes: [], targetKept: 8, keptMet: false, stoppedBecause: 'budget', pilots: [], analysis: {}, gitDirty: true, pairs: [pair(0)], discarded: [], summary: summarize([pair(0)], []) };
    expect(() => ControlSliceResult.parse(base)).not.toThrow();
    expect(() => ControlSliceResult.parse({ ...base, extra: 1 })).toThrow();
  });
});
