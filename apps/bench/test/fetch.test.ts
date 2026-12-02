import { describe, expect, it } from 'vitest';
import fx from './fixtures.json';
import { decodeV3Swap, decodeV4Swap, priceE8 } from '../src/fetch/decode.ts';
import { makeBlockTs } from '../src/fetch/blockTs.ts';
import { parseKlines } from '../src/fetch/klines.ts';
import { computeGap } from '../src/realGap.ts';
import type { TapeTrade } from '@gemel/sdk';

const noTs = () => {
  throw new Error('log carries blockTimestamp');
};
const v3 = { chain: 'base', source: 'base-v3-500', tsOf: noTs } as const;
const v4 = { chain: 'base', source: 'base-v4-500', tsOf: noTs } as const;
const word = (data: string, i: number) => BigInt('0x' + data.slice(2 + i * 64, 2 + (i + 1) * 64));

describe('decode', () => {
  it('decodeV3Swap_sign: amount1 > 0 is a buy, amountIn is amount1', () => {
    const t = decodeV3Swap(fx.v3buy, v3);
    const a1 = BigInt.asIntN(256, word(fx.v3buy.data, 1));
    const a0 = BigInt.asIntN(256, word(fx.v3buy.data, 0));
    expect(a1 > 0n).toBe(true);
    expect(t.side).toBe('buy');
    expect(t.amountIn).toBe(a1.toString());
    expect(t.amountOut).toBe((-a0).toString());
  });

  it('decodeV3Swap_sign: amount0 > 0 is a sell, amountIn is wei', () => {
    const t = decodeV3Swap(fx.v3sell, v3);
    const a0 = BigInt.asIntN(256, word(fx.v3sell.data, 0));
    expect(t.side).toBe('sell');
    expect(t.amountIn).toBe(a0.toString());
  });

  it('decodeV4Swap_signFlipped: amount1 < 0 is a buy, amountIn is -amount1', () => {
    const t = decodeV4Swap(fx.v4buy, v4);
    const a1 = BigInt.asIntN(128, word(fx.v4buy.data, 1));
    expect(a1 < 0n).toBe(true);
    expect(t.side).toBe('buy');
    expect(t.amountIn).toBe((-a1).toString());
  });

  it('decodeV4Swap_signFlipped: amount0 < 0 is a sell, amountIn is -amount0', () => {
    const t = decodeV4Swap(fx.v4sell, v4);
    const a0 = BigInt.asIntN(128, word(fx.v4sell.data, 0));
    expect(t.side).toBe('sell');
    expect(t.amountIn).toBe((-a0).toString());
  });

  it('priceE8_fromSqrtPrice: matches a floating-point computation', () => {
    const sqrt = word(fx.v3buy.data, 2);
    const hand = (Number(sqrt) / 2 ** 96) ** 2 * 1e12 * 1e8;
    const got = priceE8(sqrt);
    expect(Math.abs(got - hand) / hand).toBeLessThan(1e-6);
    const usd = got / 1e8;
    expect(usd).toBeGreaterThan(100);
    expect(usd).toBeLessThan(100000);
  });

  it('uses the log blockTimestamp when present', () => {
    expect(decodeV3Swap(fx.v3buy, v3).ts).toBe(Number(BigInt(fx.v3buy.blockTimestamp)));
  });
});

describe('blockTs', () => {
  it('blockTs_linearCheck: linear anchors map blocks, others throw', () => {
    const f = makeBlockTs({ block: 100, tsMs: 1_000_000 }, { block: 200, tsMs: 1_020_000 }, 200);
    expect(f(150)).toBe(1_010_000);
    expect(() => makeBlockTs({ block: 100, tsMs: 1_000_000 }, { block: 200, tsMs: 1_020_200 }, 200)).toThrow(/not linear/);
    expect(() => makeBlockTs({ block: 100, tsMs: 1_000_000 }, { block: 200, tsMs: 1_010_000 }, 200)).toThrow(/not linear/);
  });
});

describe('klines', () => {
  it('klines_parse: rows become [tsSec, closeE8]', () => {
    const rows = [
      [1796248446000, '1655.00000000', '1657.00000000', '1654.00000000', '1656.11000000', '1', 1796248446999, '1', 1, '1', '1', '0'],
      [1796248447000, '1656.11000000', '1658.00000000', '1655.00000000', '1657.25000000', '1', 1796248447999, '1', 1, '1', '1', '0'],
    ];
    expect(parseKlines(rows)).toEqual([
      [1796248446, 165611000000],
      [1796248447, 165725000000],
    ]);
  });
});

describe('realGap', () => {
  const t = (chain: 'base' | 'unichain', ts: number, p: number): TapeTrade => ({
    chain,
    source: chain === 'base' ? 'base-v3-500' : 'uni-v4-500',
    ts,
    block: ts,
    logIndex: 0,
    tx: '0xab',
    side: 'buy',
    amountIn: '1',
    amountOut: '1',
    postPriceE8: p,
    liquidity: '1',
    sqrtPriceX96: '1',
  });

  it('realGap_timeWeighted: Base 100 vs Unichain 101 for 10 s is about 99.5 bps', () => {
    const g = computeGap([t('base', 0, 100e8), t('unichain', 0, 101e8)], 0, 10);
    expect(g.twGapBps).toBeCloseTo(99.5, 1);
    expect(g.p95GapBps).toBeCloseTo(99.5, 1);
    expect(g.maxGap.gapBps).toBeCloseTo(99.5, 1);
    expect(g.nBase).toBe(1);
    expect(g.nUni).toBe(1);
  });

  it('realGap_timeWeighted: weights by seconds held, not by trade count', () => {
    // 5 s at 0 bps, then 5 s at 100 bps -> mean 50 bps (approx)
    const g = computeGap([t('base', 0, 100e8), t('unichain', 0, 100e8), t('unichain', 5, 101e8)], 0, 10);
    expect(g.twGapBps).toBeCloseTo(49.75, 1);
  });
});

describe('provenance', () => {
  it('rpcOrigin_dropsSecrets: userinfo, path key and query key are not kept', async () => {
    const { rpcOrigin } = await import('../src/fetch/tape.ts');
    expect(rpcOrigin('https://user:pw@rpc.example.com/v2/SECRETKEY?apikey=SECRET2')).toBe('https://rpc.example.com');
  });
});
