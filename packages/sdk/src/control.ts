// The control: two plain Uniswap v4 pools (no hook), one on Base Sepolia and one on Unichain Sepolia, holding half of
// Gemel's depth each. They show what two separate pools do with the same trades: their prices drift apart until an
// arbitrageur closes the gap.
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeFunctionData,
  http,
  parseAbi,
  toEventSelector,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type Transport,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { erc20Abi, poolSwapTestAbi, stateViewAbi } from './abi/index.ts';
import { CHAINS, readRpcUrl, sendRpcUrl } from './chains.ts';
import { POOL_MANAGER, POOL_SWAP_TEST, Q96, STATE_VIEW, USDC } from './constants.ts';
import { loadControl } from './deployments.ts';
import { arbSize } from './math/arb.ts';
import type { ChainKey, Side } from './results.ts';
import type { ControlDeployment, PoolKey } from './types.ts';

const KEYS: ChainKey[] = ['base', 'unichain'];
const MIN_PRICE_LIMIT = 4295128739n + 1n;
const MAX_PRICE_LIMIT = 1461446703485210103287273052203988822378723970342n - 1n;
/** Fixed so a send needs no estimate (a lagging node may not have seen the approvals yet). */
const CONTROL_GAS = 600_000n;

export const poolManagerSwapEvent = parseAbi([
  'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)',
]);

/** topic0 of the PoolManager's `Swap` event. */
export const CONTROL_SWAP_TOPIC: Hex = toEventSelector(poolManagerSwapEvent[0]);

export interface ControlPrice {
  sqrtPriceX96: bigint;
  liquidity: bigint;
  /** Quote (USDC raw) per base (gETH wei), X96. */
  priceX96: bigint;
}

/** Options shared by the control calls; the signer defaults to the bench key from the environment. */
export interface ControlOptions {
  account?: LocalAccount;
  control?: ControlDeployment;
  transports?: Partial<Record<ChainKey, { read?: Transport; send?: Transport }>>;
}

/** What one control swap did, from the pool's own `Swap` event. */
export interface ControlSwapResult {
  tx: Hex;
  amountOut: bigint;
  block: bigint;
  amountIn: bigint;
  /** The pool's price and liquidity right after the swap. */
  sqrtPriceX96: bigint;
  liquidity: bigint;
}

/** |a − b| over their mean, in basis points; symmetric. */
export function gapBps(a: bigint, b: bigint): number {
  const hi = a > b ? a : b;
  const lo = a > b ? b : a;
  if (hi + lo === 0n) return 0;
  return Number(((hi - lo) * 2n * 10_000_000n) / (hi + lo)) / 1000;
}

const isqrt = (n: bigint): bigint => {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
};

/** Quote per base, X96, from a pool's √price. `baseIsCurrency0` says which way the pool's own price points. */
export function priceX96FromSqrt(sqrtPriceX96: bigint, baseIsCurrency0: boolean): bigint {
  if (sqrtPriceX96 <= 0n) throw new RangeError('sqrtPriceX96 must be positive');
  return baseIsCurrency0 ? (sqrtPriceX96 * sqrtPriceX96) / Q96 : (Q96 * Q96 * Q96) / (sqrtPriceX96 * sqrtPriceX96);
}

/** The √price whose quote-per-base is `priceX96`: what a pool initialised at that price starts with. */
export function sqrtPriceX96FromPrice(priceX96: bigint, baseIsCurrency0: boolean): bigint {
  if (priceX96 <= 0n) throw new RangeError('priceX96 must be positive');
  // token1/token0 price (X96) is priceX96 when base is currency0, else Q96²/priceX96.
  const p1per0X96 = baseIsCurrency0 ? priceX96 : (Q96 * Q96) / priceX96;
  return isqrt(p1per0X96 * Q96);
}

/** Whether gETH (the base) is currency0 in a pool key whose other token is USDC. */
export const baseIsCurrency0 = (key: PoolKey, usdc: Address): boolean => key.currency1.toLowerCase() === usdc.toLowerCase();

/** The base's virtual reserve at a price: x = L/√P (base is currency0) or L·√P (base is currency1). */
export function virtualBaseOf(liquidity: bigint, sqrtPriceX96: bigint, baseIsC0: boolean): bigint {
  return baseIsC0 ? (liquidity * Q96) / sqrtPriceX96 : (liquidity * sqrtPriceX96) / Q96;
}

interface Ctx {
  control: ControlDeployment;
  read: Record<ChainKey, PublicClient>;
  send: Record<ChainKey, PublicClient>;
  account?: LocalAccount;
  transports: NonNullable<ControlOptions['transports']>;
}

/** Highest block this process has sent a control transaction in, per chain: reads wait for the node to reach it. */
const seenBlock: Record<ChainKey, bigint> = { base: 0n, unichain: 0n };

function benchAccount(): LocalAccount {
  const raw = (typeof process !== 'undefined' ? process.env.GEMEL_BENCH_KEY : undefined)?.trim();
  if (!raw || !/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) throw new Error('set GEMEL_BENCH_KEY to a 32-byte hex private key');
  return privateKeyToAccount((raw.startsWith('0x') ? raw : `0x${raw}`) as Hex);
}

function ctxOf(o: ControlOptions, needAccount: boolean): Ctx {
  const control = o.control ?? loadControl();
  const mk = (c: ChainKey, which: 'read' | 'send') =>
    createPublicClient({
      chain: CHAINS[c],
      transport: o.transports?.[c]?.[which] ?? http(which === 'read' ? readRpcUrl(c) : sendRpcUrl(c)),
    }) as PublicClient;
  const ctx: Ctx = {
    control,
    read: { base: mk('base', 'read'), unichain: mk('unichain', 'read') },
    send: { base: mk('base', 'send'), unichain: mk('unichain', 'send') },
    transports: o.transports ?? {},
  };
  if (needAccount) ctx.account = o.account ?? benchAccount();
  return ctx;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A head at least as new as everything this process sent, from the endpoint that took the sends. */
async function freshBlock(ctx: Ctx, chain: ChainKey): Promise<bigint> {
  for (let i = 0; i < 40; i++) {
    const n = await ctx.send[chain].getBlockNumber();
    if (n >= seenBlock[chain]) return n;
    await sleep(500);
  }
  throw new Error(`${chain}: the endpoint never reached block ${seenBlock[chain]}`);
}

async function priceOn(ctx: Ctx, chain: ChainKey): Promise<ControlPrice> {
  const c = ctx.control.chains[chain];
  let last: unknown;
  // A load-balanced node can be asked for a block it has not seen yet ("resource not found"): take a fresh head and retry.
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const blockNumber = await freshBlock(ctx, chain);
      const sv = { address: STATE_VIEW[chain], abi: stateViewAbi, blockNumber } as const;
      const [slot0, liquidity] = await Promise.all([
        ctx.send[chain].readContract({ ...sv, functionName: 'getSlot0', args: [c.poolId] }),
        ctx.send[chain].readContract({ ...sv, functionName: 'getLiquidity', args: [c.poolId] }),
      ]);
      const sqrtPriceX96 = BigInt(slot0[0]);
      return { sqrtPriceX96, liquidity: BigInt(liquidity), priceX96: priceX96FromSqrt(sqrtPriceX96, baseIsCurrency0(c.poolKey, USDC[chain])) };
    } catch (e) {
      last = e;
      await sleep(500);
    }
  }
  throw last;
}

/** Each control pool's price (quote per base, X96), √price and in-range liquidity, read through StateView. */
export async function controlPrices(opts: ControlOptions = {}): Promise<Record<ChainKey, ControlPrice>> {
  const ctx = ctxOf(opts, false);
  const [base, unichain] = await Promise.all(KEYS.map((c) => priceOn(ctx, c)));
  return { base, unichain };
}

async function ensureApproval(ctx: Ctx, chain: ChainKey, token: Address): Promise<void> {
  const account = ctx.account!;
  const spender = POOL_SWAP_TEST[chain];
  const held = await ctx.send[chain].readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [account.address, spender] });
  if (held >= 1n << 200n) return;
  const wallet = createWalletClient({ account, chain: CHAINS[chain], transport: ctx.transports[chain]?.send ?? http(sendRpcUrl(chain)) });
  const hash = await wallet.sendTransaction({
    to: token,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, (1n << 256n) - 1n] }),
    gas: 100_000n,
  });
  const r = await ctx.send[chain].waitForTransactionReceipt({ hash });
  seenBlock[chain] = r.blockNumber > seenBlock[chain] ? r.blockNumber : seenBlock[chain];
  if (r.status !== 'success') throw new Error(`${chain}: approval reverted: ${hash}`);
}

/** Approves the swap router for both tokens of a control pool (once). */
export async function ensureControlApprovals(chain: ChainKey, opts: ControlOptions = {}): Promise<void> {
  const ctx = ctxOf(opts, true);
  const k = ctx.control.chains[chain].poolKey;
  await ensureApproval(ctx, chain, k.currency0);
  await ensureApproval(ctx, chain, k.currency1);
}

interface RawSwap {
  zeroForOne: boolean;
  amountSpecified: bigint;
}

async function sendSwap(ctx: Ctx, chain: ChainKey, s: RawSwap): Promise<ControlSwapResult> {
  const c = ctx.control.chains[chain];
  const account = ctx.account!;
  const wallet = createWalletClient({ account, chain: CHAINS[chain], transport: ctx.transports[chain]?.send ?? http(sendRpcUrl(chain)) });
  const hash = await wallet.writeContract({
    address: POOL_SWAP_TEST[chain],
    abi: poolSwapTestAbi,
    functionName: 'swap',
    args: [
      c.poolKey,
      { zeroForOne: s.zeroForOne, amountSpecified: s.amountSpecified, sqrtPriceLimitX96: s.zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT },
      { takeClaims: false, settleUsingBurn: false },
      '0x',
    ],
    gas: CONTROL_GAS,
  });
  const receipt = await ctx.send[chain].waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${chain}: control swap reverted: ${hash}`);
  if (receipt.blockNumber > seenBlock[chain]) seenBlock[chain] = receipt.blockNumber;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== POOL_MANAGER[chain].toLowerCase()) continue;
    let ev;
    try {
      ev = decodeEventLog({ abi: poolManagerSwapEvent, data: log.data, topics: log.topics });
    } catch {
      continue;
    }
    if (ev.args.id.toLowerCase() !== c.poolId.toLowerCase()) continue;
    // The event carries the swapper's deltas: the token paid is negative, the token received positive.
    const a0 = BigInt(ev.args.amount0);
    const a1 = BigInt(ev.args.amount1);
    const [paid, got] = s.zeroForOne ? [-a0, a1] : [-a1, a0];
    return { tx: hash, amountIn: paid, amountOut: got, block: receipt.blockNumber, sqrtPriceX96: BigInt(ev.args.sqrtPriceX96), liquidity: BigInt(ev.args.liquidity) };
  }
  throw new Error(`${chain}: no Swap event for the control pool in ${hash}`);
}

/**
 * Exact-input swap on a control pool through Uniswap's PoolSwapTest, empty hook data. `buy` spends `amountIn` raw USDC
 * for gETH, `sell` spends `amountIn` gETH wei for USDC.
 */
export async function controlSwap(chain: ChainKey, side: Side, amountIn: bigint, opts: ControlOptions = {}): Promise<ControlSwapResult> {
  if (amountIn <= 0n) throw new RangeError('amountIn must be positive');
  const ctx = ctxOf(opts, true);
  const c = ctx.control.chains[chain];
  const baseC0 = baseIsCurrency0(c.poolKey, USDC[chain]);
  // buy: input is the quote; with base = currency1 that is currency0 -> zeroForOne.
  const zeroForOne = side === 'buy' ? baseC0 === false : baseC0 === true;
  return sendSwap(ctx, chain, { zeroForOne, amountSpecified: -amountIn });
}

export interface ArbStep {
  txs: Hex[];
  baseSize: bigint;
  /** Quote received on the richer pool minus quote paid on the cheaper one, raw USDC, fees included. */
  profitQuote: bigint;
  gapBpsBefore: number;
  gapBpsAfter: number;
}

/**
 * One arbitrage step between the two control pools: buy `arbSize` of base on the cheaper pool (exact output), sell
 * the same amount into the richer one (exact input). Null when the gap is inside the fee band.
 */
export async function controlArbStep(opts: ControlOptions = {}): Promise<ArbStep | null> {
  const ctx = ctxOf(opts, true);
  const p = await controlPrices(opts);
  const flags = Object.fromEntries(KEYS.map((c) => [c, baseIsCurrency0(ctx.control.chains[c].poolKey, USDC[c])])) as Record<ChainKey, boolean>;
  const gapBefore = gapBps(p.base.priceX96, p.unichain.priceX96);
  if (p.base.priceX96 === p.unichain.priceX96) return null;
  const cheap: ChainKey = p.base.priceX96 < p.unichain.priceX96 ? 'base' : 'unichain';
  const rich: ChainKey = cheap === 'base' ? 'unichain' : 'base';
  const fee = ctx.control.chains[cheap].poolKey.fee;
  const size = arbSize(
    p[cheap].liquidity,
    virtualBaseOf(p[cheap].liquidity, p[cheap].sqrtPriceX96, flags[cheap]),
    p[rich].liquidity,
    virtualBaseOf(p[rich].liquidity, p[rich].sqrtPriceX96, flags[rich]),
    fee,
  );
  if (size === 0n) return null;

  // Buy base on the cheap pool: pay quote, receive exactly `size` base.
  const buyZeroForOne = flags[cheap] === false; // quote is currency0 when base is currency1
  const bought = await sendSwap(ctx, cheap, { zeroForOne: buyZeroForOne, amountSpecified: size });
  // Sell what was bought into the richer pool.
  const sellZeroForOne = flags[rich] === true;
  const sold = await sendSwap(ctx, rich, { zeroForOne: sellZeroForOne, amountSpecified: -bought.amountOut });
  const after = {
    [cheap]: priceX96FromSqrt(bought.sqrtPriceX96, flags[cheap]),
    [rich]: priceX96FromSqrt(sold.sqrtPriceX96, flags[rich]),
  } as Record<ChainKey, bigint>;
  return {
    txs: [bought.tx, sold.tx],
    baseSize: bought.amountOut,
    profitQuote: sold.amountOut - bought.amountIn,
    gapBpsBefore: gapBefore,
    gapBpsAfter: gapBps(after.base, after.unichain),
  };
}
