/**
 * The size of the trade that closes the price gap between two constant-product pools as far as their fees allow:
 * buy base on the cheaper pool, sell the same base into the richer one. Same function as
 * `contracts/test/replay/ArbMath.sol`, checked against the vectors it writes.
 *
 * Each pool is its liquidity L (√k) and its virtual base reserve x (price L²/x²). With γ = g/1e6:
 *   Δ = (γ·L_rich·x_cheap − L_cheap·x_rich) / (γ·(L_cheap + L_rich)),  0 when that is not positive,
 * which is positive exactly when P_rich / P_cheap > 1/γ².
 */

const PIPS = 1_000_000n;
const Q96 = 1n << 96n;
const MAX_UINT256 = (1n << 256n) - 1n;

function checked(x: bigint, what: string): bigint {
  if (x < 0n || x > MAX_UINT256) throw new RangeError(`arbSize: ${what} leaves uint256`);
  return x;
}

/** Base to buy on the cheaper pool and sell into the richer one; 0n inside the fee band. Throws where the library reverts. */
export function arbSize(lCheap: bigint, xCheap: bigint, lRich: bigint, xRich: bigint, feePips: number): bigint {
  for (const [v, n] of [[lCheap, 'lCheap'], [xCheap, 'xCheap'], [lRich, 'lRich'], [xRich, 'xRich']] as const) checked(v, n);
  if (!Number.isInteger(feePips) || feePips < 0 || feePips >= 2 ** 24) throw new RangeError('arbSize: feePips is not a uint24');
  const g = checked(PIPS - BigInt(feePips), 'fee');
  const gain = checked(g * lRich * xCheap, 'gain');
  const cost = checked(PIPS * lCheap * xRich, 'cost');
  if (gain <= cost) return 0n;
  return (gain - cost) / checked(g * checked(lCheap + lRich, 'liquidity'), 'denominator');
}

/** Virtual base reserve of in-range liquidity at a price: L·2^96/√P (floor). */
export function virtualBase(liquidity: bigint, sqrtPriceX96: bigint): bigint {
  return (liquidity * Q96) / sqrtPriceX96;
}

/** Virtual quote reserve of in-range liquidity at a price: L·√P/2^96 (floor). */
export function virtualQuote(liquidity: bigint, sqrtPriceX96: bigint): bigint {
  return (liquidity * sqrtPriceX96) / Q96;
}
