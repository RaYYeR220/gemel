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
/** Where a fill went: its own chain, and whether its batch also paid the other chain (netted across both). */
export const LatencyPath = z.enum(['base-solo', 'base-netted', 'unichain-solo', 'unichain-netted']);
export type LatencyPath = z.infer<typeof LatencyPath>;
export const LatencyPhase = z.enum(['A', 'B', 'C', 'D']);
export type LatencyPhase = z.infer<typeof LatencyPhase>;

const Ms = z.number().nullable();
const UintStrEarly = z.string().regex(/^\d+$/);
const BlockStats = z.object({ p50: z.number().nullable(), p95: z.number().nullable(), max: z.number().nullable() });

/** Fill latency over a set of samples; percentiles are nearest rank, `p99Ms` only from 100 samples up. */
export const LatencyStats = z.object({
  n: z.number().int().nonnegative(),
  p50Ms: Ms,
  p95Ms: Ms,
  p99Ms: Ms,
  minMs: Ms,
  maxMs: Ms,
  /** Resolution of the block times the samples come from: 200 on Base, 1000 on Unichain. */
  resolutionMs: z.union([z.literal(200), z.literal(1000)]),
  /** Origin-chain blocks from the order's block to the block that paid it. */
  settleBlocks: BlockStats,
  /** Lasna blocks from `OrderSeen` to the `BatchCleared` that sent the fill. */
  seenToClearBlocks: BlockStats,
  /**
   * When every sample at or above p95 comes from one batch: that batch, its orders, and the percentile without it.
   * Absent when the tail spans several batches.
   */
  tail: z
    .object({
      batchId: z.number().int(),
      group: z.string().nullable(),
      orderIds: z.array(UintStrEarly),
      latencyMs: z.number().int(),
      settleBlocks: z.number().int(),
      p95WithoutMs: Ms,
      nWithout: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
});
export type LatencyStats = z.infer<typeof LatencyStats>;

/** One complete fill: every leg found, latency from origin and settle block times on the order's own chain. */
export const LatencySample = z.object({
  key: z.string(),
  phase: LatencyPhase,
  group: z.string().optional(),
  chain: ChainKey,
  side: Side,
  path: LatencyPath,
  orderId: UintStr,
  amountIn: UintStr,
  amountOut: UintStr,
  originTx: Hex,
  originBlock: z.number().int(),
  originTsMs: z.number().int(),
  seenLasnaBlock: z.number().int(),
  seenLasnaTx: Hex,
  batchId: z.number().int(),
  clearLasnaBlock: z.number().int(),
  clearLasnaTx: Hex,
  crossChain: z.boolean(),
  priceX96: UintStr,
  settleId: z.number().int(),
  settleTx: Hex,
  settleBlock: z.number().int(),
  settleTsMs: z.number().int(),
  settleBlocksAfterOrigin: z.number().int(),
  seenToClearBlocks: z.number().int(),
  skips: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  resolutionMs: z.union([z.literal(200), z.literal(1000)]),
  /** Local clock: the fill first seen by polling the hook, minus the moment the signed swap was handed to the RPC. */
  clientMs: z.number().int().nullable(),
  /** The fill was traced again after the run: the watch gave up while its endpoint still served the order as pending. */
  retraced: z.boolean().optional(),
});
export type LatencySample = z.infer<typeof LatencySample>;

/** An order that is not a sample: refunded, reclaimed, stuck, still pending, incompletely traced or never placed. */
export const LatencyOther = z.object({
  key: z.string(),
  phase: LatencyPhase,
  group: z.string().optional(),
  chain: ChainKey,
  side: Side,
  outcome: z.enum(['filled', 'refunded', 'reclaimed', 'stuck', 'pending', 'reverted', 'send-failed', 'sign-failed']),
  incomplete: z.boolean(),
  orderId: UintStr.nullable(),
  originTx: Hex.nullable(),
  settleTx: Hex.nullable(),
  /** For a refund: settle block time minus origin block time. */
  refundLatencyMs: z.number().int().nullable(),
  error: z.string().optional(),
});
export type LatencyOther = z.infer<typeof LatencyOther>;

export const LatencyExample = z.object({
  orderId: UintStr,
  originTx: Hex,
  /** The Lasna transaction that cleared the batch and sent the settlement. */
  lasnaTx: Hex,
  settleTx: Hex,
  latencyMs: z.number().int(),
});
export type LatencyExample = z.infer<typeof LatencyExample>;

const PathRecord = <T extends z.ZodTypeAny>(t: T) =>
  z.object({ 'base-solo': t, 'base-netted': t, 'unichain-solo': t, 'unichain-netted': t });

export const LatencyResult = z.object({
  schema: z.literal('gemel.latency/1'),
  generatedAt: z.string(),
  gitSha: z.string(),
  inputs: z.record(z.unknown()),
  instance: z.enum(['main', 'ab7']),
  batchBlocks: z.number().int().positive(),
  /** First origin block time to last settle block time, unix seconds. */
  window: z.object({ fromSec: z.number().int(), toSec: z.number().int() }),
  /** Complete fills: the latency samples. */
  n: z.number().int().nonnegative(),
  /** Orders handed to the RPC (placed or not). */
  sent: z.number().int().nonnegative(),
  outcomes: z.object({
    filled: z.number().int().nonnegative(),
    refunded: z.number().int().nonnegative(),
    reclaimed: z.number().int().nonnegative(),
    stuck: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
  }),
  /** Orders with a leg no endpoint served (counted in `outcomes`, never sampled). */
  incomplete: z.number().int().nonnegative(),
  /** Swaps that reverted, were refused by the RPC, or could not be signed: no order was placed. */
  notPlaced: z.object({ reverted: z.number().int().nonnegative(), sendFailed: z.number().int().nonnegative(), signFailed: z.number().int().nonnegative() }),
  paths: PathRecord(LatencyStats),
  byPhase: z.array(LatencyStats.extend({ phase: LatencyPhase, chain: ChainKey })),
  /** Cross-chain pairs sent so both origin blocks seal together. */
  pairs: z.object({
    sent: z.number().int().nonnegative(),
    bothFilled: z.number().int().nonnegative(),
    sameLasnaBlock: z.number().int().nonnegative(),
    sameBatch: z.number().int().nonnegative(),
    /** Pairs whose two orders the clearing contract saw in different Lasna blocks. */
    split: z.array(z.string()).optional(),
  }),
  bursts: z.array(
    z.object({
      group: z.string(),
      sent: z.number().int().nonnegative(),
      filled: z.number().int().nonnegative(),
      batches: z.number().int().nonnegative(),
      crossChainBatches: z.number().int().nonnegative(),
    }),
  ),
  lasna: z.object({
    seenToClearBlocks: BlockStats,
    /**
     * Lasna block interval over the run, from header timestamps (whole seconds): what one Lasna block is in time. Lasna
     * header times serve only this interval, never a latency.
     */
    blockSec: z
      .object({ fromBlock: z.number().int(), toBlock: z.number().int(), intervals: z.number().int().positive(), medianSec: z.number(), meanSec: z.number() })
      .optional(),
  }),
  client: z.object({
    n: z.number().int().nonnegative(),
    p50Ms: Ms,
    p95Ms: Ms,
    pollMs: z.number().int().positive(),
    /** The same per chain: each chain's public read endpoint adds its own delay. */
    byChain: z
      .object({
        base: z.object({ n: z.number().int().nonnegative(), p50Ms: Ms, p95Ms: Ms }),
        unichain: z.object({ n: z.number().int().nonnegative(), p50Ms: Ms, p95Ms: Ms }),
      })
      .optional(),
  }),
  moves: z.object({
    gETH: z.object({ n: z.number().int().nonnegative(), p50Ms: Ms }),
    USDC: z.object({ n: z.number().int().nonnegative(), p50Ms: Ms }),
  }),
  /** lREACT the clearing contract spent on the run: its balance before, after (once idle), and per order sent. */
  lreact: z.object({
    startWei: UintStr,
    endWei: UintStr,
    spentWei: UintStr,
    orders: z.number().int().nonnegative(),
    perOrder: z.number().nonnegative().nullable(),
    pilot: z.object({ orders: z.number().int().nonnegative(), spentWei: UintStr, perOrder: z.number().nonnegative().nullable() }).nullable(),
  }),
  examples: PathRecord(z.array(LatencyExample)),
  samples: z.array(LatencySample),
  others: z.array(LatencyOther),
  method: z.string(),
  /** Reference points the measured numbers are read against; quoted, not measured here. */
  context: z.object({
    keeper: z.object({ ms: z.number(), source: z.string() }),
    legacyBlockSec: z.number(),
    text: z.string(),
  }),
});
export type LatencyResult = z.infer<typeof LatencyResult>;
/** What the Foundry suite ran, from `forge test --json`: suites, tests by outcome, and the fuzz and invariant settings. */
export const ForgeSummary = z.object({
  suites: z.number().int().nonnegative(),
  tests: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative().optional(),
  fuzzRuns: z.number().int().positive(),
  invariantRuns: z.number().int().positive(),
  invariantDepth: z.number().int().positive(),
}).strict();
export type ForgeSummary = z.infer<typeof ForgeSummary>;

/**
 * One negative control sent to the live pools. `expect: 'revert'`: the transaction landed with status 0 and replaying it
 * at its block gives `error`. `expect: 'refund'`: the order rested, then its input came back by the clearing
 * contract's callback. `ok` is true only when exactly that was seen. `skipped` rows carry the reason in `observed`.
 */
export const SafetyControl = z.object({
  name: z.string(),
  chain: ChainKey,
  txHash: Hex.nullable(),
  expect: z.enum(['revert', 'refund']),
  /** The custom error the control must produce (revert controls). */
  error: z.string().optional(),
  observed: z.string(),
  ok: z.boolean(),
  skipped: z.boolean().optional(),
  block: z.number().int().optional(),
  link: z.string().optional(),
  /** Which state the revert reason was replayed at: the transaction's block, or the head when the node had pruned it. */
  replay: z.enum(['block', 'latest']).optional(),
  /** Order id, for the controls that place an order. */
  orderId: z.string().optional(),
  /** What the control shows, in words. */
  label: z.string().optional(),
  /** Refund control: the settlement that paid the refund, its batch and the Lasna transaction that cleared it. */
  refund: z
    .object({ settleTx: Hex, settleId: z.string(), batchId: z.string().optional(), lasnaTx: Hex.optional(), lasnaBlock: z.string().optional() })
    .strict()
    .optional(),
}).strict();
export type SafetyControl = z.infer<typeof SafetyControl>;

export const SafetyResult = z.object({
  schema: z.literal('gemel.safety/1'),
  generatedAt: z.string(),
  gitSha: z.string(),
  inputs: z.record(z.unknown()),
  forge: ForgeSummary,
  live: z.array(SafetyControl),
  /** Raw units: gETH in wei, USDC in 6-decimal units; the safety result itself holds no amounts beyond these notes. */
  units: z.record(z.string()),
  scoreboardNote: z.string(),
  scoreboard: z.object({
    orders: z.number().int().nonnegative(),
    filled: z.number().int().nonnegative(),
    refunded: z.number().int().nonnegative(),
    reclaimed: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    stuckOrders: z.number().int().nonnegative(),
    stuckCallbacks: z.number().int().nonnegative(),
    clearFailed: z.number().int().nonnegative(),
    batches: z.number().int().nonnegative(),
  }).strict(),
}).strict();
export type SafetyResult = z.infer<typeof SafetyResult>;

/** One inventory move the clearing contract made, joined from its plan on Lasna to its burn and landing on the chains. */
export const MoveRecord = z.object({
  kind: z.enum(['gETH', 'USDC']),
  mechanism: z.enum(['teleport', 'cctp-v2-fast-forwarding']),
  from: ChainKey,
  to: ChainKey,
  id: z.string(),
  /** Smallest units of the asset (wei, or 6-decimal USDC). */
  amount: z.string(),
  status: z.enum(['requested', 'out', 'in', 'failed']),
  outTx: Hex.optional(),
  inTx: Hex.optional(),
  /** The Lasna transaction that planned the move (`InventoryMove`) and its block. */
  lasnaPlanTx: Hex,
  lasnaPlanBlock: z.string(),
  /** Batch whose settlement took the receiving chain below the watermark, and its Lasna block. */
  triggerBatchId: z.string().optional(),
  triggerBatchBlock: z.string().optional(),
  /** Block time of that batch's settlement on the receiving chain, ms (the chain's own clock). */
  triggerTsMs: z.number().optional(),
  outTsMs: z.number().optional(),
  inTsMs: z.number().optional(),
  /** Landing block time minus burn block time (the two chains' clocks). */
  burnToLandMs: z.number().optional(),
  /** Landing block time minus the triggering settlement's block time, both on the receiving chain's clock. */
  triggerToLandMs: z.number().optional(),
  /** Lasna blocks from the triggering batch to the plan. */
  planLasnaBlocksAfterBatch: z.number().int().optional(),
  /** CCTP: what the burn carried minus what the hook absorbed, in USDC smallest units. */
  feeUsdc: z.string().optional(),
  absorbedUsdc: z.string().optional(),
  resolutionMs: z.object({ out: z.number(), in: z.number() }).strict().optional(),
}).strict();
export type MoveRecord = z.infer<typeof MoveRecord>;

export const MovesResult = z.object({
  schema: z.literal('gemel.moves/1'),
  generatedAt: z.string(),
  gitSha: z.string(),
  inputs: z.record(z.unknown()),
  instance: z.enum(['main', 'ab7']),
  /** The policy as read from the clearing contract before the drain, and the drain sized from it. */
  policy: z.object({
    watermarkPct: z.number(),
    before: z.record(z.unknown()),
    plan: z.record(z.unknown()),
  }).strict(),
  /** What `triggerBatchId` and `triggerToLandMs` mean on each move. */
  triggerDefinition: z.string(),
  /** Raw units: gETH in wei, USDC in 6-decimal units, lREACT in wei; ms are block-clock milliseconds. */
  units: z.record(z.string()),
  /** The orders that moved custody: netted Unichain buys and Base sells. */
  orders: z.array(
    z.object({
      key: z.string(),
      chain: ChainKey,
      side: Side,
      orderId: z.string().optional(),
      amountIn: z.string(),
      outcome: z.string(),
      originTx: Hex.optional(),
      settleTx: Hex.optional(),
      batchId: z.string().optional(),
    }).strict(),
  ),
  moves: z.array(MoveRecord),
  /** Why a kind did not move, when it did not. */
  notes: z.array(z.string()),
  spent: z.object({ lreactWei: z.string(), usdcDeployerUnichain: z.string(), gEthBenchBase: z.string() }).strict(),
}).strict();
export type MovesResult = z.infer<typeof MovesResult>;
const LpPayout = z
  .object({
    opId: z.string(),
    chain: ChainKey,
    /** Raw units: gETH wei and 6-decimal USDC. */
    baseAmount: z.string(),
    quoteAmount: z.string(),
    queuedLasnaTx: Hex,
    queuedLasnaBlock: z.string(),
    payTx: Hex.optional(),
    payBlock: z.string().optional(),
    /** Block time on the paying chain's own clock, ms. */
    payTsMs: z.number().optional(),
    resolutionMs: z.number().optional(),
    status: z.enum(['paid', 'unpaid']),
  })
  .strict();

/** One liquidity round trip on the live pool: deposit on one chain, shares minted on Lasna, withdrawal requested on another. */
export const LpResult = z
  .object({
    schema: z.literal('gemel.lp/1'),
    generatedAt: z.string(),
    gitSha: z.string(),
    inputs: z.record(z.unknown()),
    instance: z.enum(['main', 'ab7']),
    deposit: z
      .object({
        chain: ChainKey,
        tx: Hex,
        block: z.string(),
        tsMs: z.number(),
        resolutionMs: z.number(),
        depositId: z.string(),
        baseAmount: z.string(),
        quoteAmount: z.string(),
        /** The clearing contract's mid price (raw quote per raw base, x 2^96) the gETH leg was sized at. */
        midPriceX96: z.string(),
      })
      .strict(),
    mint: z
      .object({
        shares: z.string(),
        lasnaTx: Hex,
        lasnaBlock: z.string(),
        /** Local clock from handing the deposit to the RPC until polling saw the shares. */
        clientMsFromDepositSent: z.number(),
        pollMs: z.number(),
      })
      .strict(),
    withdrawal: z
      .object({
        chain: ChainKey,
        requestTx: Hex,
        block: z.string(),
        tsMs: z.number(),
        resolutionMs: z.number(),
        withdrawId: z.string(),
        shares: z.string(),
        minBase: z.string(),
        minQuote: z.string(),
        /** `SharesBurned` on Lasna: the request was valued and its shares burned. */
        burnLasnaTx: Hex,
        burnLasnaBlock: z.string(),
        /** Reason code of a `WithdrawRejected`, when the request was refused. */
        rejectedReason: z.number().int().optional(),
      })
      .strict(),
    payouts: z.array(LpPayout),
    /** Which path paid: everything on the requested chain, or the requested chain first and the rest from the other. */
    path: z.enum(['requested-chain-only', 'split-across-chains', 'other-chain-only', 'none']),
    /** Request block time to the first and last payout, each on its own chain's block clock. */
    msRequestToFirstPayout: z.number().nullable(),
    msRequestToLastPayout: z.number().nullable(),
    refusals: z.array(z.string()),
    notes: z.array(z.string()),
    units: z.record(z.string()),
    spent: z.object({ lreactWei: z.string(), usdcNet: z.string(), gEthNet: z.string() }).strict(),
  })
  .strict();
export type LpResult = z.infer<typeof LpResult>;
export { Sha };

// ---------------------------------------------------------------- replay of the real tape

const Reserves = z.object({ base: UintStr, quote: UintStr });

/** One scaled tape order: chain index (0 Base, 1 Unichain), side, exact input in raw units, tape row index. */
export const ReplayOrderIn = z.object({
  i: z.number().int().nonnegative(),
  chain: z.union([z.literal(0), z.literal(1)]),
  side: Side,
  amountIn: UintStr,
});
export type ReplayOrderIn = z.infer<typeof ReplayOrderIn>;

export const ReplaySplit = z.enum(['even', 'depth']);
export type ReplaySplit = z.infer<typeof ReplaySplit>;

/** One control market: two plain v4 pools (Base, Unichain) holding Gemel's depth between them. */
export const ReplayControlSpec = z.object({
  label: z.string().regex(/^[a-z0-9-]+$/),
  split: ReplaySplit,
  /** Share of the depth in the Base pool. */
  baseShare: z.number().min(0).max(1),
  feePips: z.number().int().positive(),
  tickSpacing: z.number().int().positive(),
  reserves: z.tuple([Reserves, Reserves]),
});
export type ReplayControlSpec = z.infer<typeof ReplayControlSpec>;

/** A depth level: Gemel's total reserves and the controls that share them out. */
export const ReplayDepth = z.object({
  label: z.string().regex(/^[a-z0-9-]+$/),
  basis: z.string(),
  gemelReserves: Reserves,
  controls: z.array(ReplayControlSpec).min(1),
});
export type ReplayDepth = z.infer<typeof ReplayDepth>;

export const ReplayInput = z.object({
  schema: z.literal('gemel.replay-input/2'),
  inputs: z.record(z.unknown()),
  window: z.object({ fromSec: z.number().int(), toSec: z.number().int() }),
  scaleDiv: z.number().int().positive(),
  /** Whether the pinned divisor dropped too much volume and the fallback was used. */
  scaleFallback: z.boolean(),
  /** The pinned depth (depths[0]) and each control pool's half of it under an even split. */
  gemelReserves: Reserves,
  controlReserves: Reserves,
  /** The depth-proportional split: the Base share of the source pools' median in-range depth. */
  depthSplit: z.object({ baseShare: z.number().min(0).max(1), basis: z.string() }),
  depths: z.array(ReplayDepth).min(1),
  seconds: z.array(z.object({ t: z.number().int(), orders: z.array(ReplayOrderIn).min(1) })),
  dropped: z.object({ n: z.number().int().nonnegative(), volumeShare: z.number().min(0).max(1) }),
  /** The same orders as parallel arrays, for the Solidity reader. */
  flat: z.object({
    i: z.array(z.number().int()),
    t: z.array(z.number().int()),
    chain: z.array(z.number().int()),
    isBuy: z.array(z.boolean()),
    amountIn: z.array(UintStr),
  }),
});
export type ReplayInput = z.infer<typeof ReplayInput>;

const LedgerPair = z.object({ base: UintStr, quote: UintStr });

/** What the Foundry replay (contracts/test/replay/Replay.t.sol) wrote, one depth level. Integers are strings. */
export const ReplayLedger = z.object({
  schema: z.literal('gemel.replay-ledger/2'),
  depth: z.string(),
  window: z.object({ fromSec: z.number().int(), toSec: z.number().int() }),
  scaleDiv: z.number().int().positive(),
  gemel: z.object({
    feePips: z.number().int(),
    seed: LedgerPair,
    start: LedgerPair,
    end: LedgerPair,
    totalShares: UintStr,
    batches: z.number().int().nonnegative(),
    inventoryMoves: z.number().int().nonnegative(),
    drainBlocks: z.number().int().nonnegative(),
  }),
  checks: z.record(z.number().int()),
  n: z.object({ orders: z.number().int(), arbs: z.number().int(), reserves: z.number().int() }),
  controls: z.array(
    z.object({
      label: z.string(),
      feePips: z.number().int(),
      tickSpacing: z.number().int(),
      liquidity: z.tuple([UintStr, UintStr]),
      deposited: z.tuple([LedgerPair, LedgerPair]),
      withdrawn: z.tuple([LedgerPair, LedgerPair]),
      arbsUnprofitable: z.number().int().nonnegative(),
    }),
  ),
  orders: z.array(
    z.object({
      i: z.number().int(),
      chain: z.union([z.literal(0), z.literal(1)]),
      side: Side,
      amountIn: UintStr,
      placedSec: z.number().int(),
      gemel: z.object({
        id: z.number().int(),
        amountOut: UintStr,
        filledSec: z.number().int().nullable(),
        outcome: z.enum(['filled', 'refunded', 'reclaimed', 'pending']),
      }),
      /** One entry per control, in `controls` order. */
      control: z.object({ amountOut: z.array(UintStr), preSqrtPriceX96: z.array(UintStr) }),
    }),
  ),
  arbs: z.array(
    z.object({
      control: z.number().int(),
      sec: z.number().int(),
      cheap: z.number().int(),
      baseSize: UintStr,
      quoteIn: UintStr,
      quoteOut: UintStr,
    }),
  ),
  reserves: z.array(
    z.object({
      sec: z.number().int(),
      gemel: z.tuple([UintStr, UintStr]),
      /** Per control, its [Base, Unichain] pool prices. */
      controlSqrtPriceX96: z.array(z.tuple([UintStr, UintStr])),
    }),
  ),
});
export type ReplayLedger = z.infer<typeof ReplayLedger>;

/** Signed cost to the trader in bps: volume-weighted mean; median and p90 over orders. */
export const CostStats = z.object({ n: z.number().int().nonnegative(), mean: z.number(), median: z.number(), p90: z.number() });
export type CostStats = z.infer<typeof CostStats>;
const VenueCosts = z.object({ gemel: CostStats, control: CostStats });

export const ReplayLp = z.object({
  gemelPnlVsHoldBps: z.number(),
  controlPnlVsHoldBps: z.number(),
  /** What the cross-chain arbitrageur took out of the control pools, USDC at replay scale. */
  controlArbProfitQuote: z.number(),
  controlArbLossBpsOfTvl: z.number(),
  /** One pool on both chains: there is no cross-chain gap to take. */
  gemelArbProfitQuote: z.literal(0),
});
export type ReplayLp = z.infer<typeof ReplayLp>;

const GapStats = z.object({ twBps: z.number().nonnegative(), p95Bps: z.number().nonnegative(), maxBps: z.number().nonnegative() });

export const ReplayGap = z.object({
  controlTwBps: z.number().nonnegative(),
  controlP95Bps: z.number().nonnegative(),
  controlMaxBps: z.number().nonnegative(),
  gemelBps: z.literal(0),
  gemelStructural: z.literal(true),
});
export type ReplayGap = z.infer<typeof ReplayGap>;

/** Gemel's batches netting opposite flow: the share of its notional matched inside a batch and the fee it did not pay. */
export const ReplayCow = z.object({
  matchedVolumeShare: z.number().min(0).max(1),
  matchedVolumeUsd: z.number().nonnegative(),
  totalVolumeUsd: z.number().nonnegative(),
  /** What a pool charging its fee on every order would have earned on the matched volume, USDC at replay scale. */
  lpFeeForgoneUsd: z.number().nonnegative(),
  lpFeeForgoneBpsOfTvl: z.number().nonnegative(),
});
export type ReplayCow = z.infer<typeof ReplayCow>;

const ControlRef = z.object({ label: z.string(), split: ReplaySplit, baseShare: z.number(), feePips: z.number().int() });

/** One (depth, fee tier, split) comparison. Gemel at 0.30% is the contracts' replay; at 0.05% it is MODELED. */
export const ReplayScenario = z.object({
  depth: z.string(),
  feePips: z.number().int(),
  gemelSource: z.enum(['contracts', 'modeled']),
  control: ControlRef,
  costVsOwnMidBps: VenueCosts,
  /** The control against each trade's own pre-trade pool price: the per-trade definition, for sensitivity. */
  controlCostVsPreTradeBps: CostStats,
  traderCostBps: VenueCosts,
  lp: ReplayLp,
  gap: ReplayGap,
  cow: ReplayCow,
  controlArbs: z.number().int().nonnegative(),
});
export type ReplayScenario = z.infer<typeof ReplayScenario>;

export const ReplayControlWin = z.object({
  depth: z.string(),
  feePips: z.number().int(),
  split: ReplaySplit,
  metric: z.string(),
  gemel: z.number(),
  control: z.number(),
});
export type ReplayControlWin = z.infer<typeof ReplayControlWin>;

export const ReplayResult = z.object({
  schema: z.literal('gemel.replay/1'),
  generatedAt: z.string(),
  gitSha: z.string(),
  inputs: z.record(z.unknown()),
  window: z.object({ fromSec: z.number().int(), toSec: z.number().int() }),
  scaleDiv: z.number().int().positive(),
  depth: z.object({ label: z.string(), units: z.string(), gemelBaseEth: z.number(), gemelQuoteUsd: z.number() }),
  /** The control the headline figures compare against. */
  control: ControlRef,
  n: z.object({
    replayed: z.number().int().nonnegative(),
    dropped: z.number().int().nonnegative(),
    droppedVolumeShare: z.number().min(0).max(1),
    gemelFilled: z.number().int().nonnegative(),
    gemelRefunded: z.number().int().nonnegative(),
    gemelPending: z.number().int().nonnegative(),
    gemelWaitedOverOneBatch: z.number().int().nonnegative(),
    gemelBatches: z.number().int().nonnegative(),
    gemelInventoryMoves: z.number().int().nonnegative(),
    controlArbs: z.number().int().nonnegative(),
  }),
  /** Headline: against each venue's own price at the start of the second the order was placed in. */
  costVsOwnMidBps: VenueCosts,
  /** Against the 1 s reference close of the placement second; without outside arbitrage this is mostly drift. */
  traderCostBps: VenueCosts.extend({ byChain: z.object({ base: VenueCosts, unichain: VenueCosts }) }),
  /** Blocks of the replay clock from placement to fill; the control fills in the block the order lands in. */
  latencyBlocks: z.object({
    gemel: z.object({ mean: z.number(), p50: z.number(), p95: z.number(), max: z.number() }),
    control: z.literal(0),
  }),
  lp: ReplayLp,
  gap: ReplayGap.extend({ bySplit: z.object({ even: GapStats, depth: GapStats }) }),
  cow: ReplayCow,
  scenarios: z.array(ReplayScenario).min(1),
  controlWins: z.array(ReplayControlWin),
  claims: z.record(z.string()),
  definitions: z.record(z.string()),
  /** Disclosures about what the replay left out (absent from files written before it was added). */
  notes: z.array(z.string()).min(1).optional(),
});
export type ReplayResult = z.infer<typeof ReplayResult>;

/** One gas figure a Gas test logs, with the test that logged it. */
export const GasFigure = z.object({
  test: z.string(),
  label: z.string(),
  gas: z.number().int().positive(),
}).strict();
export type GasFigure = z.infer<typeof GasFigure>;

/** A live figure read from a receipt, or the reason it could not be read. */
export const GasLive = z.discriminatedUnion('available', [
  z.object({
    available: z.literal(true),
    what: z.string(),
    chain: z.enum(['lasna', 'base', 'unichain']),
    tx: Hex,
    block: z.number().int().nonnegative(),
    gasUsed: z.number().int().positive(),
    /** The most gas the transaction was allowed, where the chain sets one. */
    limit: z.number().int().positive().optional(),
  }).strict(),
  z.object({
    available: z.literal(false),
    what: z.string(),
    chain: z.enum(['lasna', 'base', 'unichain']),
    tx: Hex,
    reason: z.string(),
  }).strict(),
]);
export type GasLive = z.infer<typeof GasLive>;

export const GasResult = z.object({
  schema: z.literal('gemel.gas/1'),
  generatedAt: z.string(),
  gitSha: z.string(),
  gitShaMeaning: z.string(),
  /** Reactive's per-reaction gas cap. */
  cap: z.number().int().positive(),
  harness: z.object({
    command: z.string(),
    /** The budget the Gas tests assert, below the cap. */
    budget: z.number().int().positive(),
    tests: z.number().int().positive(),
    passed: z.number().int().nonnegative(),
    /** Every figure the tests log. */
    figures: z.array(GasFigure),
    /** The worst clearing across the clearing shapes, deficit variant included. */
    worstClearing: GasFigure,
    deficitVariant: GasFigure,
    heaviestOpsJob: GasFigure,
    heaviestLoopReaction: GasFigure,
    resendSettlements: GasFigure,
  }).strict(),
  live: z.object({
    deployment: z.string(),
    batchId: z.number().int().nonnegative(),
    /** From the batch's BatchCleared event: orders filled in it, and orders it left waiting. */
    filled: z.number().int().nonnegative(),
    waiting: z.number().int().nonnegative(),
    clearing: GasLive,
    settles: z.array(GasLive),
  }).strict(),
  notes: z.array(z.string()),
}).strict();
export type GasResult = z.infer<typeof GasResult>;

// ------------------------------------------------------------------ control slice (results/control-slice.json)

/** An order reduced to what a side-by-side needs: where it was placed, where it was paid, how long it took. */
export const OrderTraceLite = z
  .object({
    orderId: z.string().regex(/^\d+$/),
    originTx: Hex,
    settleTx: Hex.nullable(),
    latencyMs: z.number().nullable(),
  })
  .strict();
export type OrderTraceLite = z.infer<typeof OrderTraceLite>;

const CostBpsPair = z.tuple([z.number(), z.number()]);
const RawAmount = z.string().regex(/^-?\d+$/);

/** The sizes a pair traded, raw units: USDC bought on Base, gETH sold on Unichain, and the reference price used to size them. */
const SlicePairSizes = z
  .object({
    buyQuoteIn: RawAmount,
    sellBaseIn: RawAmount,
    refPriceX96: RawAmount,
    gemelBuyBaseOut: RawAmount,
    gemelSellQuoteOut: RawAmount,
    controlBuyBaseOut: RawAmount,
    controlSellQuoteOut: RawAmount,
  })
  .strict();

export const ControlSlicePair = z
  .object({
    index: z.number().int().nonnegative(),
    sizes: SlicePairSizes,
    /** gETH wei the control's Unichain leg sold (sized at the mean of the two pools' prices). */
    controlSellBaseIn: RawAmount,
    gemel: z
      .object({
        base: OrderTraceLite,
        uni: OrderTraceLite,
        batchId: RawAmount,
        priceX96: RawAmount,
        /** [Base buy, Unichain sell], signed against the trader: positive is worse than the venue's mid before sending. */
        costBps: CostBpsPair,
      })
      .strict(),
    control: z
      .object({
        baseTx: Hex,
        uniTx: Hex,
        costBps: CostBpsPair,
        /** The two control pools' price gap right after the pair, before the arbitrage step. */
        gapBpsAfter: z.number(),
        arb: z
          .object({
            txs: z.array(Hex),
            /** Quote the arbitrageur kept: what it sold for minus what it paid, raw USDC; the LPs' net loss. */
            profitQuote: RawAmount,
            gapBpsAfter: z.number(),
          })
          .strict()
          .nullable(),
      })
      .strict(),
  })
  .strict();
export type ControlSlicePair = z.infer<typeof ControlSlicePair>;

const DiscardedLeg = z
  .object({
    orderId: z.string().regex(/^\d+$/),
    outcome: z.string(),
    batchId: RawAmount.nullable(),
    amountOut: RawAmount,
    /** Against the sell size's implied mid; null when the order did not fill. */
    costBps: z.number().nullable(),
  })
  .strict();

/** A pair that ran and was dropped, with what both venues did anyway. */
export const DiscardedPair = z
  .object({
    index: z.number().int().nonnegative(),
    reason: z.string(),
    gemel: z.object({ base: DiscardedLeg, uni: DiscardedLeg, buyQuoteIn: RawAmount, sellBaseIn: RawAmount }).strict(),
    /** Recovered from the control pools' own Swap events; null when the control legs did not run. */
    control: z
      .object({
        buyBaseOut: RawAmount,
        sellBaseIn: RawAmount,
        sellQuoteOut: RawAmount,
        costBps: CostBpsPair,
        gapBpsAfter: z.number(),
        arbProfitQuote: RawAmount.nullable(),
        gapBpsAfterArb: z.number().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type DiscardedPair = z.infer<typeof DiscardedPair>;

export const ControlSliceResult = z
  .object({
    schema: z.literal('gemel.controlslice/1'),
    generatedAt: z.string(),
    gitSha: z.string(),
    inputs: z.record(z.unknown()),
    /** What the slice does and does not show, in words. */
    notes: z.array(z.string()),
    /** Kept pairs wanted, whether that was met, and why the run stopped. */
    targetKept: z.number().int().positive(),
    keptMet: z.boolean(),
    stoppedBecause: z.string(),
    /** Pairs run on the same pools before the recorded run and left out of it. */
    pilots: z.array(z.record(z.unknown())),
    /** Depth, cost split, drift and LP-loss scale, derived from the data above. */
    analysis: z.record(z.unknown()),
    /** The working tree had uncommitted changes when the run was made. */
    gitDirty: z.boolean(),
    /** Pairs that stand: Gemel's two hooks agreed on one batch and one price, and no one else touched the pools. */
    pairs: z.array(ControlSlicePair),
    /** Pairs that were run and then dropped, with the reason. */
    discarded: z.array(DiscardedPair),
    summary: z
      .object({
        keptPairs: z.number().int().nonnegative(),
        gemelCostBpsMean: z.number().nullable(),
        controlCostBpsMean: z.number().nullable(),
        controlGapBpsMean: z.number().nullable(),
        /** Asserted from both hooks' last batch and price for every kept pair, not assumed. */
        gemelGapBps: z.literal(0),
        /** Sum of the arbitrageur's profit over the kept pairs, raw USDC: the control LPs' net loss to arbitrage. */
        lpArbLossQuote: RawAmount,
        discardedPairs: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type ControlSliceResult = z.infer<typeof ControlSliceResult>;
