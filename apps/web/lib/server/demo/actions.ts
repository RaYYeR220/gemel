import 'server-only';
import { keccak256 } from 'viem';
import {
  BLOCK_MS,
  MIN_BUY_IN,
  Q96,
  loadControl,
  minOutFromQuote,
  quoteFromState,
  type ChainKey,
  type GemelStatus,
  type Hex,
  type Holdings,
  type MathOrder,
  type PlacedOrder,
  type Side,
  type SwapParams,
} from '@gemel/sdk';
import type {
  CustodyDTO,
  DemoAction,
  DemoOrderDTO,
  DemoResultDTO,
  DemoTxDTO,
  DrainGateDTO,
  DrainRefusalDTO,
} from '@/lib/dto';
import { SIGNER_FLOOR, fundsGuard, type GuardInput, type MoveGate, type Spend } from './guard.ts';
import type { DemoConfig } from './limits.ts';
import { MIN_SEND_MS, broadcastFailure, type Counted, type DemoSigner, type NonceKeeper } from './signer.ts';

/** Fixed demo sizes: a buy takes 0.2 USDC, a sell 0.00012 gETH. */
export const BUY_IN = 200_000n;
export const SELL_IN = 120_000_000_000_000n;
export const amountFor = (side: Side): bigint => (side === 'buy' ? BUY_IN : SELL_IN);

/**
 * Tolerance under each order's quote. On a pool this thin one 0.2 USDC order moves the price about 2%, so the
 * minimum fill leaves room for one other order in the same batch.
 */
export const SLIPPAGE_BPS = 400;

/** Orders per chain in a burst. */
export const BURST_SIZE = 5;
/** Unichain's orders go 50 ms past a whole second, Base's 700 ms later, so both reach the same Lasna block. */
export const BURST_OFFSET_MS = 50;
export const BURST_BASE_LAG_MS = 700;

/**
 * The inventory policy's watermark: a chain holding less than a quarter of an asset's inventory across both chains
 * (net of what they owe) gets a move from the other chain (`Operations._moveSize`). It is a constant of the clearing
 * contract, not a stored parameter.
 */
export const WATERMARK = { num: 1n, den: 4n } as const;
export const WATERMARK_BPS = Number((WATERMARK.num * 10_000n) / WATERMARK.den);
/** A watermark move smaller than this waits (`MIN_MOVE_BASE`, 0.001 gETH). */
export const MIN_MOVE_GETH = 10n ** 15n;
/** The drain buy is the smallest one that crosses the watermark, plus 10%. */
export const DRAIN_MARGIN = { num: 11n, den: 10n } as const;

export const otherChain = (c: ChainKey): ChainKey => (c === 'base' ? 'unichain' : 'base');

/** Buy when the signer's gETH on the chain is worth less than its USDC there, at the pool's mid; otherwise sell. */
export function chooseSide(h: Pick<Holdings, 'usdc' | 'gEth'>, midPriceX96: bigint): Side {
  const gEthWorth = (h.gEth * midPriceX96) / Q96;
  return gEthWorth < h.usdc ? 'buy' : 'sell';
}

/** When a burst started at `nowMs` pushes each chain's orders: the next whole second + 50 ms, and 700 ms after that. */
export function burstSchedule(nowMs: number): { unichainAtMs: number; baseAtMs: number } {
  const unichainAtMs = Math.floor(nowMs / 1000) * 1000 + 1000 + BURST_OFFSET_MS;
  return { unichainAtMs, baseAtMs: unichainAtMs + BURST_BASE_LAG_MS };
}

const covers = (held: bigint, need: bigint, floor: bigint) => held >= (need > floor ? need : floor);

/** Which chain buys in a burst (the other sells): Base, unless only the reverse is affordable for the signer. */
export function burstBuyChain(holdings: Partial<Record<ChainKey, Holdings>>): ChainKey {
  const can = (buy: ChainKey) => {
    const b = holdings[buy];
    const s = holdings[otherChain(buy)];
    return !!b && !!s && covers(b.usdc, BUY_IN * BigInt(BURST_SIZE), SIGNER_FLOOR.usdc) && covers(s.gEth, SELL_IN * BigInt(BURST_SIZE), SIGNER_FLOOR.gEth);
  };
  return can('base') || !can('unichain') ? 'base' : 'unichain';
}

export interface DrainSizing {
  /** Base's and the pool's gETH inventory as the clearing contract books it (raw). */
  have: bigint;
  total: bigint;
  /** The smallest payout that leaves Base under the watermark. */
  outMin: bigint;
  /** The smallest buy whose quote pays `outMin`; undefined when no buy on this curve pays that much. */
  amountInMin?: bigint;
  /** `amountInMin` plus 10%, rounded up: the buy to send. */
  amountIn?: bigint;
  /** What `amountIn` is quoted to pay. */
  expectedOut?: bigint;
  baseShareBps: number;
  /** After the buy, the move the watermark asks for might still be under the minimum move, and wait. */
  moveMayWait: boolean;
}

const shareBps = (have: bigint, total: bigint) => (total === 0n ? 0 : Number((have * 10_000n) / total));

/**
 * The Base buy that empties Base's gETH just past the watermark. A fill on Base pays its gETH out of Base's
 * inventory, so a payout `out` leaves `have − out` of `total − out`; the watermark is crossed once
 * `4 · (have − out) < total − out`, that is `3 · out > 4 · have − total`. The USDC for that payout comes from the
 * exact quote at the current reserves (the pool is thin: the buy moves the price a lot), found by bisection.
 * Returns `notNeeded` when Base is already under the watermark.
 */
export function drainSizing(status: GemelStatus): DrainSizing | { notNeeded: true; have: bigint; total: bigint; baseShareBps: number } {
  const free = (c: ChainKey) => status.chains[c].mirror.free.base;
  const owed = (c: ChainKey) => status.chains[c].mirror.deficit.base;
  const have = free('base');
  const gross = have + free('unichain');
  const debts = owed('base') + owed('unichain');
  const total = gross > debts ? gross - debts : 0n;
  const baseShareBps = shareBps(have, total);
  // Crossed once den · (have − out) < num · (total − out), i.e. (den − num) · out > den · have − num · total.
  const excess = WATERMARK.den * have - WATERMARK.num * total;
  if (excess < 0n) return { notNeeded: true, have, total, baseShareBps };
  const outMin = excess / (WATERMARK.den - WATERMARK.num) + 1n;

  const reserves = status.reserves;
  const pays = (amountIn: bigint) => {
    const q = quoteFromState(reserves, { side: 'buy', amountIn });
    return q.filled ? q.amountOut : 0n;
  };
  // The search stops at a thousand times the curve's USDC: a payout that even that cannot buy has no buy at all.
  const ceiling = reserves.quote * 1000n + MIN_BUY_IN;
  let lo = MIN_BUY_IN;
  let amountInMin: bigint | undefined;
  if (pays(lo) >= outMin) {
    amountInMin = lo;
  } else {
    let hi = lo * 2n;
    while (hi <= ceiling && pays(hi) < outMin) {
      lo = hi;
      hi *= 2n;
    }
    if (hi <= ceiling) {
      // pays(lo) < outMin <= pays(hi)
      while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n;
        if (pays(mid) >= outMin) hi = mid;
        else lo = mid;
      }
      amountInMin = hi;
    }
  }
  // A watermark move aims at no less than 3/8 of the inventory; below the minimum move it waits.
  const mayWait = (out: bigint) => {
    const after = total > out ? total - out : 0n;
    const left = have > out ? have - out : 0n;
    return (after * 3n) / 8n - left < MIN_MOVE_GETH;
  };
  if (amountInMin === undefined) return { have, total, outMin, baseShareBps, moveMayWait: mayWait(outMin) };
  const amountIn = (amountInMin * DRAIN_MARGIN.num + DRAIN_MARGIN.den - 1n) / DRAIN_MARGIN.den;
  const expectedOut = pays(amountIn);
  return { have, total, outMin, amountInMin, amountIn, expectedOut, baseShareBps, moveMayWait: mayWait(expectedOut) };
}

const custodyOf = (status: GemelStatus): Record<ChainKey, CustodyDTO> => {
  const one = (c: ChainKey): CustodyDTO => ({
    gEth: status.chains[c].mirror.free.base.toString(),
    usdc: status.chains[c].mirror.free.quote.toString(),
  });
  return { base: one('base'), unichain: one('unichain') };
};

const CHAIN_OF_INDEX: readonly ChainKey[] = ['base', 'unichain'];

/**
 * What holds the next gETH move back, from the clearing contract's move slot: a move still under way (the policy
 * starts one at a time per asset), or the pause after a failed one (`readyBlock`). The policy's other gates, a deposit
 * waiting to land and the pool not yet seeded on both chains, have no view; the copy hedges on the first, and the
 * second was passed when the pool was first funded on both chains.
 */
export function moveGateOf(gate: MoveGate | undefined): DrainGateDTO | undefined {
  if (!gate) return undefined;
  if (gate.phase !== 0) {
    return {
      kind: 'move-in-flight',
      moveId: gate.id.toString(),
      fromChain: CHAIN_OF_INDEX[gate.from] ?? 'base',
      toChain: CHAIN_OF_INDEX[gate.to] ?? 'unichain',
      amount: gate.amount.toString(),
    };
  }
  if (gate.readyBlock > gate.lasnaBlock) {
    return { kind: 'paused', untilLasnaBlock: gate.readyBlock.toString(), lasnaBlock: gate.lasnaBlock.toString() };
  }
  return undefined;
}

/** What a click on `action` would do now, decided from the pool's state and the signer's balances. */
export type Plan =
  | { kind: 'swap'; chain: ChainKey; side: Side; spend: Spend[] }
  | { kind: 'burst'; buyChain: ChainKey; spend: Spend[] }
  | { kind: 'drain'; sizing: DrainSizing & { amountIn: bigint }; spend: Spend[] }
  | { kind: 'drain-refused'; body: Omit<DrainRefusalDTO, 'lastMove'>; sizing?: DrainSizing }
  | { kind: 'control'; spend: Spend[] };

/** The chains an action sends on. */
export const chainOfAction = (action: DemoAction): ChainKey | 'both' =>
  action === 'swap-unichain' ? 'unichain' : action === 'burst' || action === 'control' ? 'both' : 'base';

export function planAction(action: DemoAction, input: GuardInput, config: Pick<DemoConfig, 'drainMaxUsdc'>): Plan {
  const { status, holdings } = input;
  switch (action) {
    case 'swap-base':
    case 'swap-unichain': {
      const chain: ChainKey = action === 'swap-base' ? 'base' : 'unichain';
      const h = holdings[chain];
      const side = h ? chooseSide(h, status.midPriceX96) : 'buy';
      return { kind: 'swap', chain, side, spend: [{ chain, side, amountIn: amountFor(side) }] };
    }
    case 'burst': {
      const buyChain = burstBuyChain(holdings);
      const spend: Spend[] = [];
      for (let i = 0; i < BURST_SIZE; i++) {
        spend.push({ chain: buyChain, side: 'buy', amountIn: BUY_IN }, { chain: otherChain(buyChain), side: 'sell', amountIn: SELL_IN });
      }
      return { kind: 'burst', buyChain, spend };
    }
    case 'drain-base': {
      const sizing = drainSizing(status);
      const signerUsdc = holdings.base?.usdc ?? 0n;
      const body = (error: DrainRefusalDTO['error'], needUsdc?: bigint, gate?: DrainGateDTO): Omit<DrainRefusalDTO, 'lastMove'> => ({
        error,
        ...(gate ? { gate } : {}),
        ...(needUsdc !== undefined ? { needUsdc: needUsdc.toString() } : {}),
        capUsdc: config.drainMaxUsdc.toString(),
        signerUsdc: signerUsdc.toString(),
        custody: custodyOf(status),
        baseShareBps: sizing.baseShareBps,
        watermarkBps: WATERMARK_BPS,
      });
      // A buy cannot start a move the policy is holding back: say why instead of spending on it.
      const gate = moveGateOf(input.moveGate);
      if (gate) return { kind: 'drain-refused', body: body('drain-gated', 'amountIn' in sizing ? sizing.amountIn : undefined, gate) };
      if ('notNeeded' in sizing) return { kind: 'drain-refused', body: body('drain-not-needed') };
      const { amountIn } = sizing;
      if (amountIn === undefined || amountIn > config.drainMaxUsdc || amountIn > signerUsdc) {
        return { kind: 'drain-refused', body: body('drain-over-cap', amountIn), sizing };
      }
      return { kind: 'drain', sizing: { ...sizing, amountIn }, spend: [{ chain: 'base', side: 'buy', amountIn }] };
    }
    case 'control':
      // The plain pools are traded from the same signer: the same 0.2 USDC buy on Base.
      return { kind: 'control', spend: [{ chain: 'base', side: 'buy', amountIn: BUY_IN }] };
  }
}

// ---------------------------------------------------------------- errors

/** Inside the signer lock, the signer's fresh balances (less what is still in flight) cannot pay for the orders. */
export class FundsShort extends Error {
  constructor() {
    super('the demo signer cannot pay for these orders');
    this.name = 'FundsShort';
  }
}

/** Inside the signer lock, the signer's balances could not be read. */
export class FundsUnread extends Error {
  constructor(cause: unknown) {
    super('the demo signer balances could not be read', { cause });
    this.name = 'FundsUnread';
  }
}

/** Too little of the click's time is left to sign and send: nothing was sent, try again. */
export class TooLate extends Error {
  constructor(public readonly retryAfterSec = 5) {
    super('too little of the click time is left to send');
    this.name = 'TooLate';
  }
}

/** The send endpoint refused the transaction with a pre-pool validation error: it was not sent. */
export class BroadcastRefused extends Error {
  constructor(public readonly chain: ChainKey, cause: unknown) {
    super(`${chain}: the send endpoint refused the transaction`, { cause });
    this.name = 'BroadcastRefused';
  }
}

/** The broadcast ended without an answer that rules it out: the transaction may have reached the chain, under `txHash`. */
export class BroadcastUnknown extends Error {
  constructor(public readonly chain: ChainKey, public readonly txHash: Hex, cause: unknown) {
    super(`${chain}: no clear answer to the broadcast of ${txHash}`, { cause });
    this.name = 'BroadcastUnknown';
  }
}

/** A transaction that was broadcast and confirmed, but placed no order (it reverted). */
export class SentNoOrder extends Error {
  constructor(public readonly chain: ChainKey, public readonly txHash: Hex) {
    super(`${chain}: ${txHash} placed no order`);
    this.name = 'SentNoOrder';
  }
}

// ---------------------------------------------------------------- what is in flight

/** Entries older than this no longer count: a receipt that never came does not hold funds forever. */
const IN_FLIGHT_TTL_MS = 150_000;
/** After its receipt, a spend keeps counting for two of its chain's blocks, and at least 3 s: the read endpoint trails. */
const holdAfterReceiptMs = (chain: ChainKey) => Math.max(2 * BLOCK_MS[chain], 3_000);

/** What this instance has broadcast but not yet seen confirmed, per chain: balances read meanwhile still include it. */
export class InFlight {
  private entries: { id: number; chain: ChainKey; usdc: bigint; gEth: bigint; atMs: number; untilMs?: number }[] = [];
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  add(chain: ChainKey, side: Side, amountIn: bigint): number {
    const id = ++this.seq;
    this.entries.push({ id, chain, usdc: side === 'buy' ? amountIn : 0n, gEth: side === 'sell' ? amountIn : 0n, atMs: this.now() });
    return id;
  }

  /** The chain answered for entry `id`: it stops counting `max(2 blocks, 3 s)` from now. */
  done(id: number): void {
    const e = this.entries.find((x) => x.id === id);
    if (e) e.untilMs = this.now() + holdAfterReceiptMs(e.chain);
  }

  /** `h` less what is still in flight on `chain`. */
  net(chain: ChainKey, h: Holdings): Holdings {
    const now = this.now();
    this.entries = this.entries.filter((e) => e.atMs >= now - IN_FLIGHT_TTL_MS && (e.untilMs === undefined || e.untilMs > now));
    const mine = this.entries.filter((e) => e.chain === chain);
    const sub = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
    return {
      eth: h.eth,
      usdc: sub(h.usdc, mine.reduce((a, e) => a + e.usdc, 0n)),
      gEth: sub(h.gEth, mine.reduce((a, e) => a + e.gEth, 0n)),
    };
  }
}

// ---------------------------------------------------------------- time

/**
 * The longest a broadcast is waited for: its single attempt's 4 s (`RPC_TIMEOUT_MS`, no retry: see
 * `BROADCAST_RPC_OPTS`) and a margin. Past it the transaction is `unknown`.
 */
export const BROADCAST_CAP_MS = 4_500;
/** The longest a burst waits between signing and its last push: up to the next second + 50 ms, then 700 ms. */
export const BURST_SCHEDULE_MS = 1000 + BURST_OFFSET_MS + BURST_BASE_LAG_MS;

/*
 * A click's wall time, worst case, from these constants (RECEIPT_BUDGET_MS = 18 s in the handler):
 * - every step before the broadcast (guard reads, quote, lock wait, pending read, fresh balances, signing) is raced
 *   against `deadline − MIN_SEND_MS` = 14 s (a burst's against 14 − 1.75 = 12.25 s, then its schedule ends by 14 s);
 * - the broadcast starts by 14 s and is cut at `BROADCAST_CAP_MS`: by 14 + 4.5 = 18.5 s;
 * - the count poll (`COUNT_CAP_MS`, 2.5 s) stops at the deadline (18 s; a burst's, polling both chains at once, at
 *   18 − 1.75 = 16.25 s), and so does the receipt wait: nothing runs past 18.5 s;
 * - a refused drain: guard by 14 s, then the last move for at most 4 s: 18 s.
 * So a click answers within 18.5 s plus serialisation; the unit test `deadline_worstCaseUnder24s` drives each slow
 * path to its cap on fake timers.
 */

export interface RunDeps {
  signer: DemoSigner;
  nonces: NonceKeeper;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Resolves after `ms`: how long a read, a broadcast or a receipt is waited for. */
  timeout: (ms: number) => Promise<void>;
  /** The click's end: nothing is broadcast with less than `MIN_SEND_MS` left, receipts are waited for until then. */
  deadlineMs: number;
  /** The signer's balances changed (or may have) on `chain`: read them afresh next time. */
  spent: (chain: ChainKey) => void;
  inFlight: InFlight;
  /** Broadcasts attempted in this click, and how many of them were definitively refused. */
  tally: { attempts: number; refused: number };
}

/** `p`, or `TooLate` once only `reserveMs` of the click's time is left. */
async function inTime<T>(d: RunDeps, p: Promise<T>, reserveMs: number): Promise<T> {
  p.catch(() => undefined);
  const left = d.deadlineMs - reserveMs - d.now();
  if (left <= 0) throw new TooLate();
  const r = await Promise.race([p.then((v) => ({ v })), d.timeout(left).then(() => undefined)]);
  if (!r) throw new TooLate();
  return r.v;
}

/** A step before the broadcast (a read, signing): it must end while `MIN_SEND_MS` (plus `extraMs`) is left. */
const beforeSend = <T>(d: RunDeps, p: Promise<T>, extraMs = 0) => inTime(d, p, MIN_SEND_MS + extraMs);

const orderDTO = (p: PlacedOrder, side: Side, amountIn: bigint): DemoOrderDTO => ({
  chain: p.chain,
  orderId: p.orderId.toString(),
  txHash: p.txHash,
  originTsMs: p.originTsMs,
  side,
  amountIn: amountIn.toString(),
});

/** Inside the lock: the signer's balances read afresh, less what is still in flight, must pay for `spend`. */
async function freshFunds(d: RunDeps, chains: ChainKey[], spend: readonly Spend[], extraMs = 0): Promise<void> {
  let read: Holdings[];
  try {
    read = await beforeSend(d, Promise.all(chains.map((c) => d.signer.holdings(c))), extraMs);
  } catch (err) {
    if (err instanceof TooLate) throw err;
    throw new FundsUnread(err);
  }
  const holdings: Partial<Record<ChainKey, Holdings>> = {};
  chains.forEach((c, i) => (holdings[c] = d.inFlight.net(c, read[i])));
  if (!fundsGuard(holdings, chains.length === 2 ? 'both' : chains[0], spend).ok) throw new FundsShort();
}

/** What became of one broadcast. `sent` and `unknown` both count as consumed; only `refused` was not sent. */
type Broadcast =
  | { kind: 'sent'; hash: Hex; sentAtMs: number; flight: number }
  | { kind: 'unknown'; hash: Hex; flight: number }
  | { kind: 'refused'; error: unknown };

/**
 * Hands one signed transaction to the send endpoint, once, waiting at most `BROADCAST_CAP_MS`. A hash back (or
 * "already known"): sent. A pre-pool validation error: refused. Anything else, no answer included: unknown, with its
 * hash, counted as in flight, and the cached balances dropped.
 */
async function broadcast(d: RunDeps, chain: ChainKey, raw: Hex, spend: Pick<Spend, 'side' | 'amountIn'>): Promise<Broadcast> {
  d.tally.attempts++;
  const sentAtMs = d.now();
  const call = d.signer.broadcast(chain, raw);
  call.catch(() => undefined);
  const r = await Promise.race([
    call.then(
      (hash) => ({ ok: true as const, hash }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    d.timeout(BROADCAST_CAP_MS).then(() => ({ ok: false as const, error: new Error('no answer within the broadcast cap') })),
  ]);
  if (r.ok) return { kind: 'sent', hash: r.hash, sentAtMs, flight: d.inFlight.add(chain, spend.side, spend.amountIn) };
  const how = broadcastFailure(r.error);
  if (how === 'accepted') return { kind: 'sent', hash: keccak256(raw), sentAtMs, flight: d.inFlight.add(chain, spend.side, spend.amountIn) };
  if (how === 'refused') {
    d.tally.refused++;
    return { kind: 'refused', error: r.error };
  }
  d.spent(chain);
  return { kind: 'unknown', hash: keccak256(raw), flight: d.inFlight.add(chain, spend.side, spend.amountIn) };
}

/**
 * How far from the first nonce the endpoint should count: one past the highest broadcast that was not refused. A
 * refused one below it leaves a gap the count cannot pass, so the wait then ends at its cap.
 */
export const handedOf = (bs: readonly Pick<Broadcast, 'kind'>[]): number => {
  for (let i = bs.length - 1; i >= 0; i--) if (bs[i].kind !== 'refused') return i + 1;
  return 0;
};

type Landed = { kind: 'placed'; order: DemoOrderDTO } | { kind: 'pending'; tx: DemoTxDTO } | { kind: 'failed'; tx: DemoTxDTO };

/**
 * Waits for a sent swap's receipt until the click's deadline. Placed: its order. Confirmed without an order: failed,
 * with its hash. No answer in time, or an endpoint failing: pending, with its hash.
 */
async function land(d: RunDeps, chain: ChainKey, b: Extract<Broadcast, { kind: 'sent' }>, side: Side, amountIn: bigint): Promise<Landed> {
  const tx: DemoTxDTO = { chain, txHash: b.hash };
  const placed = d.signer.placedBy(chain, b.hash, b.sentAtMs);
  // The spend stops counting as in flight a little after the chain answers, whenever that is.
  placed.then(
    () => d.inFlight.done(b.flight),
    () => d.inFlight.done(b.flight),
  );
  const r = await Promise.race([
    placed.then(
      (p) => ({ ok: true as const, p }),
      (e: unknown) => ({ ok: false as const, e }),
    ),
    d.timeout(Math.max(0, d.deadlineMs - d.now())).then(() => ({ late: true as const })),
  ]);
  if ('late' in r) return { kind: 'pending', tx };
  if (r.ok) return { kind: 'placed', order: orderDTO(r.p, side, amountIn) };
  const e = r.e as Error;
  // A revert or a receipt without the order is final; anything else (an endpoint failing) leaves it unknown.
  if (e?.name === 'SwapReverted' || /placed no order/.test(e?.message ?? '')) return { kind: 'failed', tx };
  return { kind: 'pending', tx };
}

/**
 * One swap: quoted, protected 4% under the quote; under the chain's lock the nonce is read from the send endpoint, the
 * funds are checked afresh, and it is signed and broadcast; then its receipt is waited for.
 */
async function swapOnce(d: RunDeps, p: { chain: ChainKey; side: Side; amountIn: bigint }): Promise<Landed> {
  const q = await beforeSend(d, d.signer.quote({ side: p.side, amountIn: p.amountIn }));
  const params: SwapParams = { ...p, minOut: minOutFromQuote(q, SLIPPAGE_BPS), deadline: 0 };
  const { value: b } = await d.nonces.withNonce(
    p.chain,
    async (nonce): Promise<Counted<Broadcast>> => {
      await freshFunds(d, [p.chain], [p]);
      const raw = await beforeSend(d, d.signer.signSwap(params, nonce));
      const out = await broadcast(d, p.chain, raw, p);
      return { value: out, handed: handedOf([out]) };
    },
    { deadlineMs: d.deadlineMs },
  );
  if (b.kind === 'refused') throw new BroadcastRefused(p.chain, b.error);
  if (b.kind === 'unknown') throw new BroadcastUnknown(p.chain, b.hash, undefined);
  try {
    return await land(d, p.chain, b, p.side, p.amountIn);
  } finally {
    d.spent(p.chain);
  }
}

const RECEIPT_LATE = 'Sent; no receipt within the time this page waits. Follow it on the explorer.';

/** A single order's result: placed, or pending with its hash. A confirmed transaction with no order throws `SentNoOrder`. */
function single(action: DemoAction, l: Landed, note?: string): DemoResultDTO {
  if (l.kind === 'failed') throw new SentNoOrder(l.tx.chain, l.tx.txHash);
  if (l.kind === 'pending') return { action, orders: [], pending: [l.tx], note: RECEIPT_LATE };
  return { action, orders: [l.order], ...(note ? { note } : {}) };
}

export async function runSwap(d: RunDeps, action: 'swap-base' | 'swap-unichain', chain: ChainKey, side: Side): Promise<DemoResultDTO> {
  return single(action, await swapOnce(d, { chain, side, amountIn: amountFor(side) }));
}

export async function runDrain(d: RunDeps, sizing: DrainSizing & { amountIn: bigint }): Promise<DemoResultDTO> {
  const l = await swapOnce(d, { chain: 'base', side: 'buy', amountIn: sizing.amountIn });
  const note =
    "Once this fills, Base holds under a quarter of the pool's gETH. The clearing contract starts a gETH move from Unichain " +
    'on its next step, or right after a deposit that is waiting to land' +
    (sizing.moveMayWait ? '; if the move would be under its 0.001 gETH minimum, it waits for more demand.' : '.');
  return single('drain-base', l, note);
}

const sleepUntil = async (d: RunDeps, atMs: number) => {
  const wait = atMs - d.now();
  if (wait > 0) await d.sleep(wait);
};

/** Signs `count` copies of `p` at consecutive nonces, one after another. */
async function signRun(d: RunDeps, p: SwapParams, first: number, count: number): Promise<Hex[]> {
  const raws: Hex[] = [];
  for (let i = 0; i < count; i++) raws.push(await d.signer.signSwap(p, first + i));
  return raws;
}

/** Hands every transaction to the endpoint at once, in nonce order. */
const broadcastRun = (d: RunDeps, p: SwapParams, raws: Hex[]) => Promise.all(raws.map((raw) => broadcast(d, p.chain, raw, p)));

/** The second mark of a time, `:SS.mmm`: the same in every time zone. */
const secondMark = (ms: number) => `:${new Date(ms).toISOString().slice(17, 23)}`;

/**
 * Five buys on `buyChain` and five sells on the other chain, timed to seal in one Lasna block so the batch nets them
 * against each other: Unichain's five go at the next whole second + 50 ms, Base's 700 ms later. Each order's minimum
 * fill is quoted as if only its own side cleared, less 4%, so it fills whether or not the other side nets it. Both
 * chains' locks are held (taken Base, then Unichain, always in that order) while both send endpoints are polled at
 * once until each counts its five. Every transaction it handed to an endpoint comes back: as an order, or as pending
 * or failed with its hash.
 */
export async function runBurst(d: RunDeps, buyChain: ChainKey, spend: readonly Spend[]): Promise<DemoResultDTO> {
  const sellChain = otherChain(buyChain);
  const same = (isBuy: boolean, amountIn: bigint): MathOrder[] => Array.from({ length: BURST_SIZE - 1 }, () => ({ isBuy, amountIn, minOut: 0n }));
  const [qBuy, qSell] = await beforeSend(
    d,
    Promise.all([
      d.signer.quote({ side: 'buy', amountIn: BUY_IN }, same(true, BUY_IN)),
      d.signer.quote({ side: 'sell', amountIn: SELL_IN }, same(false, SELL_IN)),
    ]),
    BURST_SCHEDULE_MS,
  );
  const params = {
    [buyChain]: { chain: buyChain, side: 'buy', amountIn: BUY_IN, minOut: minOutFromQuote(qBuy, SLIPPAGE_BPS), deadline: 0 },
    [sellChain]: { chain: sellChain, side: 'sell', amountIn: SELL_IN, minOut: minOutFromQuote(qSell, SLIPPAGE_BPS), deadline: 0 },
  } as Record<ChainKey, SwapParams>;

  let pushedAt = 0;
  const lockOpts = { deadlineMs: d.deadlineMs - BURST_SCHEDULE_MS };
  const { value: sent } = await d.nonces.withNonce(
    'base',
    async (nb): Promise<Counted<Record<ChainKey, Broadcast[]>>> => {
      const inner = await d.nonces.withNonce(
        'unichain',
        async (nu): Promise<Counted<Record<ChainKey, Broadcast[]>>> => {
          await freshFunds(d, ['base', 'unichain'], spend, BURST_SCHEDULE_MS);
          const [rawBase, rawUni] = await beforeSend(
            d,
            Promise.all([signRun(d, params.base, nb, BURST_SIZE), signRun(d, params.unichain, nu, BURST_SIZE)]),
            BURST_SCHEDULE_MS,
          );
          const at = burstSchedule(d.now());
          pushedAt = at.unichainAtMs;
          await sleepUntil(d, at.unichainAtMs);
          const uni = broadcastRun(d, params.unichain, rawUni);
          await sleepUntil(d, at.baseAtMs);
          const base = broadcastRun(d, params.base, rawBase);
          const value = { unichain: await uni, base: await base };
          // Both locks are held here: both endpoints are polled at once, and neither lock polls again on its way out.
          await Promise.all([
            d.nonces.waitCounted('unichain', nu + handedOf(value.unichain), lockOpts.deadlineMs),
            d.nonces.waitCounted('base', nb + handedOf(value.base), lockOpts.deadlineMs),
          ]);
          return { value, handed: 0 };
        },
        lockOpts,
      );
      return { value: inner.value, handed: 0 };
    },
    lockOpts,
  );

  let refused = 0;
  const pending: DemoTxDTO[] = [];
  const landed = await Promise.all(
    (['unichain', 'base'] as const).flatMap((chain) =>
      sent[chain].map(async (b) => {
        if (b.kind === 'refused') refused++;
        if (b.kind === 'unknown') pending.push({ chain, txHash: b.hash });
        if (b.kind !== 'sent') return undefined;
        return land(d, chain, b, params[chain].side, params[chain].amountIn);
      }),
    ),
  );
  d.spent('base');
  d.spent('unichain');
  const orders: DemoOrderDTO[] = [];
  const failed: DemoTxDTO[] = [];
  for (const l of landed) {
    if (l?.kind === 'placed') orders.push(l.order);
    else if (l?.kind === 'pending') pending.push(l.tx);
    else if (l?.kind === 'failed') failed.push(l.tx);
  }
  let note =
    buyChain === 'base'
      ? `Unichain sells pushed at ${secondMark(pushedAt)}, Base buys ${BURST_BASE_LAG_MS} ms later, so both reach the same Lasna block.`
      : `Unichain buys pushed at ${secondMark(pushedAt)}, Base sells ${BURST_BASE_LAG_MS} ms later (the signer is short of USDC on Base, so the sides are swapped).`;
  if (pending.length) note += ` ${pending.length} had no receipt within the time this page waits; follow them on the explorer.`;
  if (failed.length) note += ` ${failed.length} confirmed without placing an order.`;
  if (refused) note += ` ${refused} of ${BURST_SIZE * 2} were refused by the endpoint and not sent.`;
  return {
    action: 'burst',
    orders,
    ...(pending.length ? { pending } : {}),
    ...(failed.length ? { failed } : {}),
    note,
  };
}

// ---------------------------------------------------------------- the plain pools

/**
 * The plain-pool side of the demo, for when those pools exist: the same swap on a pool without Gemel, and one
 * arbitrage step after it. A port only reads and signs; wiring it means sending what it signs through this file's own
 * path (`withNonce`, `freshFunds`, `broadcast`, the click's deadline), as an order on the Gemel pool is sent.
 */
export interface ControlPort {
  signSwap(chain: ChainKey, side: Side, amountIn: bigint, nonce: number): Promise<Hex>;
  prices(): Promise<{ gapBps: number }>;
  signArbStep(nonces: Record<ChainKey, number>): Promise<{ legs: { raw: Hex; spend: Spend }[]; profitQuote: bigint }>;
}

export const CONTROL_NOT_DEPLOYED = 'plain pools not deployed yet';

/** The plain-pool button stays off with a note: the pools are not deployed, and the demo has no send path for them. */
export function controlAvailability(load: () => unknown = () => loadControl()): { ok: false; note: string } {
  try {
    load();
  } catch {
    return { ok: false, note: CONTROL_NOT_DEPLOYED };
  }
  return { ok: false, note: 'plain pools are deployed; the demo does not drive them yet' };
}
