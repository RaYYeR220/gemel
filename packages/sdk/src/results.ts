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

/** One batch interval of the LP-loss model. Loss is the arbitrageur's profit, i.e. what the LP gives up. */
export const OmniAbRow = z.object({
  dtSec: z.number().positive(),
  /** Closed form (Poisson batch arrivals at mean dtSec): probability a batch carries an arbitrage trade. */
  pTradeAnalytic: z.number().min(0).max(1),
  /** Closed form: sigma^2 / 8 * pTrade per second, in bps of pool value per day. */
  analyticLossBpsPerDay: z.number().nonnegative(),
  /** Simulation on the real 1 s path, batches every dtSec seconds; mean over every whole-second grid offset. */
  simLossBpsPerDay: z.number().nonnegative(),
  simTradesPerHour: z.number().nonnegative(),
  /** Share of simulated batches that carried an arbitrage trade. */
  simPTrade: z.number().min(0).max(1),
  /** Same losses in USD per day for every 1M USD of pool value (1 bps of 1M = 100 USD). */
  analyticLossUsdPerDayPer1M: z.number().nonnegative(),
  simLossUsdPerDayPer1M: z.number().nonnegative(),
  /** Lowest and highest sim loss across the grid offsets, and how many offsets were run. */
  simLossBpsPerDayRange: z.object({ min: z.number().nonnegative(), max: z.number().nonnegative() }),
  simPhases: z.number().int().positive(),
  /** Share of the sim loss carried by the largest 1% of arbitrage trades. */
  simTop1PctTradesLossShare: z.number().min(0).max(1),
  /** Var of dtSec-second log returns over dtSec * var of 1 s returns (1 for a random walk). */
  varianceRatio: z.number(),
});
export type OmniAbRow = z.infer<typeof OmniAbRow>;

export const OmniAbHour = z.object({
  fromSec: z.number().int(),
  sigmaPerSqrtSec: z.number().nonnegative(),
  /** Simulated loss attributed to the batches inside this hour, bps per day, in the order of `rows`. */
  simLossBpsPerDay: z.array(z.number().nonnegative()),
  /** 1 s loss under the floor in `hourlyRatio7to1`: too few arbitrage trades to read a ratio from. */
  noisy: z.boolean(),
});
export type OmniAbHour = z.infer<typeof OmniAbHour>;

/** One batch interval of the Gaussian control: the fixed-grid simulator on a seeded GBM at the realized sigma. */
export const OmniAbControlRow = z.object({
  dtSec: z.number().positive(),
  simLossBpsPerDay: z.number().nonnegative(),
  simLossUsdPerDayPer1M: z.number().nonnegative(),
  simPTrade: z.number().min(0).max(1),
  /** Control sim over the Poisson-arrival closed form at the same sigma and dt. */
  simOverAnalytic: z.number().nonnegative(),
});
export type OmniAbControlRow = z.infer<typeof OmniAbControlRow>;

export const OmniAbModel = z.object({
  status: z.literal('MODELED'),
  source: z.enum(['binance:ETHUSDT:1s', 'tape-mid']),
  window: z.object({ fromSec: z.number().int(), toSec: z.number().int() }),
  n: z.number().int().positive(),
  sigmaPerSqrtSec: z.number().nonnegative(),
  /** One-second log returns: kurtosis (3 for a Gaussian), share of unchanged seconds, largest move, moves over 10 bps. */
  returns1s: z.object({
    kurtosis: z.number().nonnegative(),
    zeroShare: z.number().min(0).max(1),
    maxAbsBps: z.number().nonnegative(),
    over10Bps: z.number().int().nonnegative(),
  }),
  feePips: z.literal(3000),
  rows: z.array(OmniAbRow).min(1),
  ratio7to1: z.object({ analytic: z.number(), sim: z.number() }),
  /** Real-path sim: the dollar gap and the ratio between 1 s and 7 s batches, to be quoted together. */
  headline: z.object({
    fromDtSec: z.number().positive(),
    toDtSec: z.number().positive(),
    fromUsdPerDayPer1M: z.number().nonnegative(),
    toUsdPerDayPer1M: z.number().nonnegative(),
    ratio: z.number(),
    text: z.string(),
  }),
  gaussianControl: z.object({
    seed: z.number().int(),
    n: z.number().int().positive(),
    /** Sigma the control path was drawn at (the real path's realized sigma) and what the drawn path realized. */
    sigmaPerSqrtSec: z.number().nonnegative(),
    realizedSigmaPerSqrtSec: z.number().nonnegative(),
    rows: z.array(OmniAbControlRow).min(1),
    ratio7to1: z.number(),
  }),
  perHour: z.array(OmniAbHour),
  /**
   * Hour-by-hour sim loss at 7 s over 1 s. Hours whose 1 s loss is under lossFloorBpsPerDay are `noisy` and left out
   * of min/median/max; lossWeighted is the sum of hourly 7 s loss over the sum of hourly 1 s loss across all hours.
   */
  hourlyRatio7to1: z.object({
    lossFloorBpsPerDay: z.number().nonnegative(),
    hoursNoisy: z.number().int().nonnegative(),
    hoursCounted: z.number().int().nonnegative(),
    hoursAbove1: z.number().int().nonnegative(),
    min: z.number().nullable(),
    median: z.number().nullable(),
    max: z.number().nullable(),
    lossWeighted: z.number().nullable(),
  }),
});
export type OmniAbModel = z.infer<typeof OmniAbModel>;

export const LiveAbInstance = z.object({
  batchBlocks: z.number().int().positive(),
  n: z.number().int().nonnegative(),
  p50Ms: z.number(),
  p95Ms: z.number(),
  driftBpsMean: z.number(),
  driftBpsP95: z.number(),
});
export type LiveAbInstance = z.infer<typeof LiveAbInstance>;

export const LiveAb = z.object({
  window: z.object({ fromSec: z.number().int(), toSec: z.number().int() }),
  perInstance: z.object({ main: LiveAbInstance, ab7: LiveAbInstance }),
  driftRatio: z.number(),
});
export type LiveAb = z.infer<typeof LiveAb>;

export const OmniAbResult = z.object({
  schema: z.literal('gemel.omniab/1'),
  generatedAt: z.string(),
  gitSha: z.string(),
  inputs: z.record(z.unknown()),
  model: OmniAbModel,
  live: LiveAb.nullable(),
});
export type OmniAbResult = z.infer<typeof OmniAbResult>;

export const SwapRoute = z.enum(['universal-router', 'pool-swap-test']);
export type SwapRoute = z.infer<typeof SwapRoute>;

const Addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const UintStr = z.string().regex(/^\d+$/);

/** One live swap into a Gemel pool through a router, with the exact calldata it sent. */
export const SwapRouteChain = z.object({
  chain: ChainKey,
  chainId: z.number().int(),
  route: SwapRoute,
  router: Addr,
  hook: Addr,
  trader: Addr,
  params: z.object({
    poolKey: z.object({ currency0: Addr, currency1: Addr, fee: z.number().int(), tickSpacing: z.number().int(), hooks: Addr }),
    zeroForOne: z.boolean(),
    amountIn: UintStr,
    minOut: UintStr,
    /** The order's own deadline inside the hook data (0 = market order). */
    hookDeadline: z.number().int().nonnegative(),
    recipient: Addr,
    /** The router's transaction deadline, unix seconds. */
    routerDeadline: z.number().int().positive(),
    /** Whether the router plan ends with a TAKE_ALL of the output currency. */
    takeAll: z.boolean(),
  }),
  calldata: Hex,
  /** Every plan tried, in order, each simulated with eth_call before anything was sent. */
  attempts: z.array(z.object({ route: SwapRoute, takeAll: z.boolean(), ok: z.boolean(), error: z.string().optional() })),
  approvals: z.array(z.object({ what: z.string(), txHash: Hex })),
  txHash: Hex,
  blockNumber: z.number().int(),
  gasUsed: z.number().int(),
  orderId: z.number().int().positive(),
  orderRecipient: Addr,
  fill: z
    .object({
      status: z.enum(['filled', 'refunded']),
      settleTxHash: Hex,
      settleBlock: z.number().int(),
      /** Paid to the recipient in the settle transaction, raw units of the output (or refunded input). */
      amountOut: UintStr,
    })
    .nullable(),
});
export type SwapRouteChain = z.infer<typeof SwapRouteChain>;

export const SwapRouteResult = z.object({
  schema: z.literal('gemel.swaproute/1'),
  generatedAt: z.string(),
  gitSha: z.string(),
  inputs: z.record(z.unknown()),
  chains: z.object({ base: SwapRouteChain, unichain: SwapRouteChain }),
});
export type SwapRouteResult = z.infer<typeof SwapRouteResult>;
export { Sha };
