import { z } from 'zod';

export const ChainKey = z.enum(['base', 'unichain']);
export type ChainKey = z.infer<typeof ChainKey>;
export const Side = z.enum(['buy', 'sell']);
export type Side = z.infer<typeof Side>;
const Hex = z.custom<`0x${string}`>((v) => typeof v === 'string' && /^0x[0-9a-fA-F]*$/.test(v));
export type Hex = `0x${string}`;
const Sha = z.string().regex(/^[0-9a-f]{64}$/);

export const TapeSourceKey = z.enum(['base-v3-500', 'base-v4-500', 'uni-v4-500']);
export type TapeSourceKey = z.infer<typeof TapeSourceKey>;

export const Source = z.object({
  key: TapeSourceKey,
  chain: ChainKey,
  rpc: z.string(),
  custom: z.boolean().optional(),
  address: z.string(),
  poolId: z.string().optional(),
  fromBlock: z.number().int(),
  toBlock: z.number().int(),
  count: z.number().int(),
});
export type Source = z.infer<typeof Source>;

export const TapeTrade = z.object({
  chain: ChainKey,
  source: TapeSourceKey,
  ts: z.number().int(),
  block: z.number().int(),
  logIndex: z.number().int(),
  tx: Hex,
  side: Side,
  amountIn: z.string(),
  amountOut: z.string(),
  postPriceE8: z.number(),
  liquidity: z.string(),
  sqrtPriceX96: z.string(),
});
export type TapeTrade = z.infer<typeof TapeTrade>;

export const TapeFile = z.object({
  schema: z.literal('gemel.tape/1'),
  window: z.object({ fromSec: z.number().int(), toSec: z.number().int() }),
  sources: z.array(Source),
  trades: z.array(TapeTrade),
});
export type TapeFile = z.infer<typeof TapeFile>;

export const PricesFile = z.object({
  schema: z.literal('gemel.prices1s/1'),
  source: z.enum(['binance:ETHUSDT:1s', 'tape-mid']),
  rows: z.array(z.tuple([z.number().int(), z.number()])),
});
export type PricesFile = z.infer<typeof PricesFile>;

export const RealGapResult = z.object({
  schema: z.literal('gemel.realgap/1'),
  generatedAt: z.string(),
  gitSha: z.string(),
  inputs: z.record(z.unknown()),
  window: z.object({ fromSec: z.number().int(), toSec: z.number().int() }),
  twGapBps: z.number(),
  p95GapBps: z.number(),
  maxGap: z.object({
    ts: z.number().int(),
    basePriceE8: z.number(),
    uniPriceE8: z.number(),
    gapBps: z.number(),
    tradeTx: Hex,
  }),
  nBase: z.number().int(),
  nUni: z.number().int(),
});
export type RealGapResult = z.infer<typeof RealGapResult>;
export { Sha };
