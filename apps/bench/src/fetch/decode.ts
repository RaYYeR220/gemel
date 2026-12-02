import type { ChainKey, Side, TapeSourceKey, TapeTrade } from '@gemel/sdk';

export const V3_SWAP_TOPIC = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
export const V4_SWAP_TOPIC = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';

export interface RawLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  blockTimestamp?: string;
  transactionHash: string;
  logIndex: string;
}

const MASK256 = (1n << 256n) - 1n;

/** Read the i-th 32-byte word of ABI data as a signed integer of `bits` width. */
function wordSigned(data: string, i: number, bits: number): bigint {
  const w = BigInt('0x' + data.slice(2 + i * 64, 2 + (i + 1) * 64)) & MASK256;
  const m = 1n << BigInt(bits);
  const low = w & (m - 1n);
  return low >= m >> 1n ? low - m : low;
}
function wordUnsigned(data: string, i: number): bigint {
  return BigInt('0x' + data.slice(2 + i * 64, 2 + (i + 1) * 64));
}

/** USDC per ETH, times 1e8, from a Q64.96 sqrt price (token0 = 18-dec ETH, token1 = 6-dec USDC). */
export function priceE8(sqrtPriceX96: bigint): number {
  const v = (sqrtPriceX96 * sqrtPriceX96 * 10n ** 12n * 10n ** 8n) >> 192n;
  return Number(v);
}

export function hexToNum(hex: string): number {
  return Number(BigInt(hex));
}

export interface DecodeCtx {
  chain: ChainKey;
  source: TapeSourceKey;
  /** Resolves block number to unix seconds when the log carries no blockTimestamp. */
  tsOf: (block: number) => number;
}

function build(log: RawLog, ctx: DecodeCtx, side: Side, amountIn: bigint, amountOut: bigint, sqrt: bigint, liq: bigint): TapeTrade {
  const block = hexToNum(log.blockNumber);
  return {
    chain: ctx.chain,
    source: ctx.source,
    ts: log.blockTimestamp ? hexToNum(log.blockTimestamp) : ctx.tsOf(block),
    block,
    logIndex: hexToNum(log.logIndex),
    tx: log.transactionHash as `0x${string}`,
    side,
    amountIn: amountIn.toString(),
    amountOut: amountOut.toString(),
    postPriceE8: priceE8(sqrt),
    liquidity: liq.toString(),
    sqrtPriceX96: sqrt.toString(),
  };
}

/** v3 Swap(sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick): amounts are pool deltas. token0 = WETH, token1 = USDC. */
export function decodeV3Swap(log: RawLog, ctx: DecodeCtx): TapeTrade {
  const a0 = wordSigned(log.data, 0, 256);
  const a1 = wordSigned(log.data, 1, 256);
  const sqrt = wordUnsigned(log.data, 2);
  const liq = wordUnsigned(log.data, 3);
  return a1 > 0n
    ? build(log, ctx, 'buy', a1, -a0, sqrt, liq)
    : build(log, ctx, 'sell', a0, -a1, sqrt, liq);
}

/** v4 Swap(id, sender, amount0, amount1, sqrtPriceX96, liquidity, tick, fee): amounts are the swapper's deltas. currency0 = ETH, currency1 = USDC. */
export function decodeV4Swap(log: RawLog, ctx: DecodeCtx): TapeTrade {
  const a0 = wordSigned(log.data, 0, 128);
  const a1 = wordSigned(log.data, 1, 128);
  const sqrt = wordUnsigned(log.data, 2);
  const liq = wordUnsigned(log.data, 3);
  return a1 < 0n
    ? build(log, ctx, 'buy', -a1, a0, sqrt, liq)
    : build(log, ctx, 'sell', -a0, a1, sqrt, liq);
}
