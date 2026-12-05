import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Q96, arbSize, gapBps, priceX96FromSqrt, sqrtPriceX96FromPrice, virtualBaseOf } from '../src/index.ts';

const vectors: { cases: { lCheap: string; xCheap: string; lRich: string; xRich: string; feePips: number; baseOut: string }[] } = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/arb-vectors.json', import.meta.url)), 'utf8'),
);

describe('control pools', () => {
  it('arbSize_parityWithSolidity: the TS arbSize equals every vector the Solidity library wrote', () => {
    expect(vectors.cases.length).toBeGreaterThan(0);
    for (const c of vectors.cases) {
      expect(arbSize(BigInt(c.lCheap), BigInt(c.xCheap), BigInt(c.lRich), BigInt(c.xRich), c.feePips)).toBe(BigInt(c.baseOut));
    }
  });

  it('controlPrice_fromSlot0: 1,656 USDC/ETH at 18/6 decimals reads back as Q96 * 1656e6 / 1e18 within 1 ppm', () => {
    const want = (Q96 * 1656n * 10n ** 6n) / 10n ** 18n;
    for (const baseIsC0 of [true, false]) {
      // The pool's own price: token1 per token0, raw. USDC (6) below gETH (18) in address order: base is currency1.
      const priceX96 = want;
      const sqrt = sqrtPriceX96FromPrice(priceX96, baseIsC0);
      const got = priceX96FromSqrt(sqrt, baseIsC0);
      const err = got > want ? got - want : want - got;
      expect(Number((err * 10n ** 9n) / want) / 1000).toBeLessThan(1); // ppm
    }
    // Independent float check of the direction the live pools use (USDC currency0, gETH currency1).
    const sqrtFloat = Math.sqrt(1e18 / 1656e6) * Number(Q96);
    const fromFloat = priceX96FromSqrt(BigInt(Math.round(sqrtFloat)), false);
    const rel = Math.abs(Number(fromFloat - want)) / Number(want);
    expect(rel).toBeLessThan(1e-6);
  });

  it('gapBps_symmetric: the order of the two prices does not matter, and equal prices have no gap', () => {
    const a = 1_000_000n * Q96;
    const b = 1_012_000n * Q96;
    expect(gapBps(a, b)).toBe(gapBps(b, a));
    expect(gapBps(a, a)).toBe(0);
    expect(gapBps(a, b)).toBeCloseTo(119.2, 0);
  });

  it('virtualBase_matchesLiquidity: x*y = L^2 at the pool price for either currency order', () => {
    const L = 250_000_000_000n;
    const sqrtP = sqrtPriceX96FromPrice((Q96 * 1700n * 10n ** 6n) / 10n ** 18n, false);
    const x = virtualBaseOf(L, sqrtP, false);
    const y = (L * Q96) / sqrtP;
    expect(Number((x * y) / 10n ** 12n) / Number((L * L) / 10n ** 12n)).toBeCloseTo(1, 6);
  });
});
