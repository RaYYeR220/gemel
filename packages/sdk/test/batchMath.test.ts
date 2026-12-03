import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { toFunctionSelector } from 'viem';
import { BatchMathError, clear, limitPriceX96, priceFromTotals, type Clearing, type MathOrder } from '../src/math/batchMath.ts';
import { mulDiv, mulDivUp } from '../src/math/fullMath.ts';
import { quoteFromState } from '../src/quote.ts';

/** One case written by contracts/script/BatchMathVectors.s.sol from the real BatchMath library. */
interface VectorCase {
  name: string;
  rb: string;
  rq: string;
  fee: string;
  orders: [boolean, string, string][];
  limits: string[];
  clearing?: {
    priceX96: string;
    active: boolean[];
    amountOut: string[];
    buyQuoteIn: string;
    sellBaseIn: string;
    ammBaseDelta: string;
    ammQuoteDelta: string;
  };
  revert?: { name: string; selector: string };
}

const vectors: { schema: string; count: string; cases: VectorCase[] } = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/batchmath-vectors.json', import.meta.url)), 'utf8'),
);

const ordersOf = (c: VectorCase): MathOrder[] =>
  c.orders.map(([isBuy, amountIn, minOut]) => ({ isBuy, amountIn: BigInt(amountIn), minOut: BigInt(minOut) }));

const expectedOf = (c: VectorCase): Clearing => {
  const x = c.clearing!;
  return {
    priceX96: BigInt(x.priceX96),
    active: x.active,
    amountOut: x.amountOut.map(BigInt),
    buyQuoteIn: BigInt(x.buyQuoteIn),
    sellBaseIn: BigInt(x.sellBaseIn),
    ammBaseDelta: BigInt(x.ammBaseDelta),
    ammQuoteDelta: BigInt(x.ammQuoteDelta),
  };
};

const run = (c: VectorCase): Clearing | BatchMathError => {
  try {
    return clear(ordersOf(c), BigInt(c.rb), BigInt(c.rq), Number(c.fee));
  } catch (e) {
    if (e instanceof BatchMathError) return e;
    throw new Error(`${c.name}: ${String(e)}`);
  }
};

// The reference pool: 10 gETH against 17,000 USDC.
const RESERVES = { base: 10n * 10n ** 18n, quote: 17_000n * 10n ** 6n };

describe('batch clearing parity with BatchMath.sol', () => {
  it('vectors_coverEveryPath', () => {
    expect(vectors.schema).toBe('gemel.batchmath-vectors/1');
    expect(vectors.cases.length).toBe(Number(vectors.count));
    expect(vectors.cases.length).toBeGreaterThanOrEqual(2000);
    const names = new Set(vectors.cases.map((c) => c.name));
    for (const n of ['singleBuy', 'singleSell', 'pureCoW', 'allLimitsPricedOut', 'marginalNotOverDropped', 'extremeLowPrice', 'extremeHighPrice', 'maxDomainAmounts', 'empty', 'zeroReserve', 'fee1e6'])
      expect(names.has(n), n).toBe(true);
    const reverts = new Set(vectors.cases.flatMap((c) => (c.revert ? [c.revert.name] : [])));
    expect([...reverts].sort()).toEqual(['AmountOverflow', 'EmptyBatch', 'FeeTooHigh', 'NoLiquidity']);
    for (const c of vectors.cases) if (c.revert) expect(c.revert.selector, c.name).toBe(toFunctionSelector(`${c.revert.name}()`));
  });

  it('parity_allVectors', () => {
    let passed = 0;
    for (const c of vectors.cases) {
      const got = run(c);
      if (c.revert) {
        expect(got, c.name).toBeInstanceOf(BatchMathError);
        expect((got as BatchMathError).code, c.name).toBe(c.revert.name);
      } else {
        expect(got, c.name).toEqual(expectedOf(c));
      }
      passed++;
    }
    expect(passed).toBe(vectors.cases.length);
  });

  it('limitPriceX96_matchesSolidity', () => {
    let checked = 0;
    for (const c of vectors.cases) {
      ordersOf(c).forEach((o, i) => {
        expect(limitPriceX96(o), `${c.name}[${i}]`).toBe(BigInt(c.limits[i]));
        checked++;
      });
    }
    expect(checked).toBeGreaterThan(10_000);
  });

  it('priceFromTotals_matchesClearPrice', () => {
    for (const c of vectors.cases) {
      if (!c.clearing) continue;
      const x = c.clearing;
      expect(priceFromTotals(BigInt(x.buyQuoteIn), BigInt(x.sellBaseIn), BigInt(c.rb), BigInt(c.rq), Number(c.fee)), c.name).toBe(
        BigInt(x.priceX96),
      );
    }
  });

  it('priceFromTotals_emptyIsMid', () => {
    expect(priceFromTotals(0n, 0n, RESERVES.base, RESERVES.quote, 3000)).toBe((RESERVES.quote << 96n) / RESERVES.base);
  });
});

describe('full-precision mulDiv', () => {
  it('mulDiv_floorsAndCeils', () => {
    const max = (1n << 256n) - 1n;
    expect(mulDiv(max, max, max)).toBe(max);
    expect(mulDiv(7n, 3n, 2n)).toBe(10n);
    expect(mulDivUp(7n, 3n, 2n)).toBe(11n);
    expect(mulDivUp(8n, 3n, 2n)).toBe(12n);
    expect(() => mulDiv(1n, 1n, 0n)).toThrow(RangeError);
    expect(() => mulDiv(max, 2n, 1n)).toThrow(RangeError);
    expect(() => mulDivUp(max, max, max - 1n)).toThrow(RangeError);
  });
});

describe('quoteFromState', () => {
  it('quote_singleBuy_matchesXyk', () => {
    const amountIn = 170n * 10n ** 6n;
    const q = quoteFromState(RESERVES, { side: 'buy', amountIn });
    const g = 1_000_000n - 3000n;
    const xyk = (RESERVES.base * g * amountIn) / (1_000_000n * RESERVES.quote + g * amountIn);
    const diff = q.amountOut > xyk ? q.amountOut - xyk : xyk - q.amountOut;
    expect(diff <= 1n).toBe(true);
    expect(q.mode).toBe('netBuy');
    expect(q.filled).toBe(true);
    expect(q.midPriceX96).toBe((RESERVES.quote << 96n) / RESERVES.base);
    expect(q.priceX96 > q.midPriceX96).toBe(true);
    expect(q.impactBps).toBeGreaterThan(0);
  });

  it('quote_belowMinimum_flagged', () => {
    expect(quoteFromState(RESERVES, { side: 'buy', amountIn: 50_000n }).belowMinimum).toBe(true);
    expect(quoteFromState(RESERVES, { side: 'sell', amountIn: 10n ** 14n }).belowMinimum).toBe(false);
  });

  it('quote_withOtherOrders_clearsTogether', () => {
    // An opposite order of equal value nets the intent out: the pool does not trade.
    const q = quoteFromState(RESERVES, { side: 'buy', amountIn: 1700n * 10n ** 6n }, [{ isBuy: false, amountIn: 10n ** 18n, minOut: 0n }]);
    expect(q.mode).toBe('cow');
    expect(q.amountOut).toBe(10n ** 18n);
    // A limit the batch price cannot meet leaves the intent out.
    const out = quoteFromState(RESERVES, { side: 'buy', amountIn: 1700n * 10n ** 6n, minOut: 10n ** 18n });
    expect(out.filled).toBe(false);
    expect(out.amountOut).toBe(0n);
  });
});
