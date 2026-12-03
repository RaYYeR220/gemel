/** Unsigned 256-bit multiply-divide, as Uniswap's FullMath computes it on chain. */

const MAX_UINT256 = (1n << 256n) - 1n;

function checkUint256(x: bigint, what: string): void {
  if (x < 0n || x > MAX_UINT256) throw new RangeError(`${what} is not a uint256: ${x}`);
}

/** floor(a·b / d) over the full 512-bit product. Throws where FullMath.mulDiv reverts: d = 0 or a result above 2^256 − 1. */
export function mulDiv(a: bigint, b: bigint, d: bigint): bigint {
  checkUint256(a, 'a');
  checkUint256(b, 'b');
  checkUint256(d, 'd');
  if (d === 0n) throw new RangeError('mulDiv by zero');
  const r = (a * b) / d;
  if (r > MAX_UINT256) throw new RangeError('mulDiv result exceeds 256 bits');
  return r;
}

/** ceil(a·b / d) over the full 512-bit product, as FullMath.mulDivRoundingUp. */
export function mulDivUp(a: bigint, b: bigint, d: bigint): bigint {
  const r = mulDiv(a, b, d);
  if ((a * b) % d === 0n) return r;
  if (r === MAX_UINT256) throw new RangeError('mulDivUp result exceeds 256 bits');
  return r + 1n;
}
