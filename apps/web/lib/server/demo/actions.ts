import 'server-only';
import {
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
  ControlResultDTO,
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
import type { DemoSigner, NonceKeeper } from './signer.ts';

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

// ---------------------------------------------------------------- the plain pools

/** The plain-pool side of the demo: the same swap on a pool without Gemel, and one arbitrage step after it. */
export interface ControlPort {
  swap(chain: ChainKey, side: Side, amountIn: bigint): Promise<Hex>;
  /** The price gap between the two plain pools, in basis points. */
  prices(): Promise<{ gapBps: number }>;
  /** One arbitrage step across the two plain pools: its transactions, each on its chain, and its profit in raw USDC. */
  arbStep(): Promise<{ txs: DemoTxDTO[]; profitQuote: bigint }>;
}

export type ControlAvailability = { ok: true; port: ControlPort } | { ok: false; note: string };

export const CONTROL_NOT_DEPLOYED = 'plain pools not deployed yet';

/**
 * Whether the plain-pool button can run. It needs the control deployment record and a port that drives those pools;
 * until both exist the button stays off with a note.
 */
export function controlAvailability(
  makePort?: () => ControlPort,
  load: () => unknown = () => loadControl(),
): ControlAvailability {
  try {
    load();
  } catch {
    return { ok: false, note: CONTROL_NOT_DEPLOYED };
  }
  if (!makePort) return { ok: false, note: 'plain pools are deployed; the demo does not drive them yet' };
  return { ok: true, port: makePort() };
}

/** The same 0.2 USDC buy on Base's plain pool, the gap it opens to Unichain's, and one arbitrage step closing it. */
export async function runControl(port: ControlPort): Promise<ControlResultDTO> {
  const swapTx = await port.swap('base', 'buy', BUY_IN);
  const before = await port.prices();
  const arb = await port.arbStep();
  const after = await port.prices();
  return {
    swapTx,
    gapBpsBefore: before.gapBps,
    gapBpsAfter: after.gapBps,
    arbTxs: arb.txs,
    lpLossQuote: arb.profitQuote.toString(),
  };
}

// ---------------------------------------------------------------- sending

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

/** A transaction that was broadcast and confirmed, but placed no order (it reverted). */
export class SentNoOrder extends Error {
  constructor(public readonly chain: ChainKey, public readonly txHash: Hex) {
    super(`${chain}: ${txHash} placed no order`);
    this.name = 'SentNoOrder';
  }
}

/** Entries older than this no longer count: a receipt that never came does not hold funds forever. */
const IN_FLIGHT_TTL_MS = 150_000;

/** What this instance has broadcast but not yet seen confirmed, per chain: balances read meanwhile still include it. */
export class InFlight {
  private entries: { id: number; chain: ChainKey; usdc: bigint; gEth: bigint; atMs: number }[] = [];
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  add(chain: ChainKey, side: Side, amountIn: bigint): number {
    const id = ++this.seq;
    this.entries.push({ id, chain, usdc: side === 'buy' ? amountIn : 0n, gEth: side === 'sell' ? amountIn : 0n, atMs: this.now() });
    return id;
  }

  remove(id: number): void {
    this.entries = this.entries.filter((e) => e.id !== id);
  }

  /** `h` less what is still in flight on `chain`. */
  net(chain: ChainKey, h: Holdings): Holdings {
    const cutoff = this.now() - IN_FLIGHT_TTL_MS;
    this.entries = this.entries.filter((e) => e.atMs >= cutoff);
    const mine = this.entries.filter((e) => e.chain === chain);
    const sub = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
    return {
      eth: h.eth,
      usdc: sub(h.usdc, mine.reduce((a, e) => a + e.usdc, 0n)),
      gEth: sub(h.gEth, mine.reduce((a, e) => a + e.gEth, 0n)),
    };
  }
}

export interface RunDeps {
  signer: DemoSigner;
  nonces: NonceKeeper;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Resolves after `ms` of real time: how long a receipt is waited for. */
  timeout: (ms: number) => Promise<void>;
  /** Receipts are waited for until this time (the request's budget, less what the lock wait took). */
  deadlineMs: number;
  /** The signer's balances changed on `chain`: read them afresh next time. */
  spent: (chain: ChainKey) => void;
  inFlight: InFlight;
}

const orderDTO = (p: PlacedOrder, side: Side, amountIn: bigint): DemoOrderDTO => ({
  chain: p.chain,
  orderId: p.orderId.toString(),
  txHash: p.txHash,
  originTsMs: p.originTsMs,
  side,
  amountIn: amountIn.toString(),
});

type Sent = { hash: Hex; sentAtMs: number; nonce: number };

/** Inside the lock: the signer's balances read afresh, less what is still in flight, must pay for `spend`. */
async function freshFunds(d: RunDeps, chains: ChainKey[], spend: readonly Spend[]): Promise<void> {
  let read: Holdings[];
  try {
    read = await Promise.all(chains.map((c) => d.signer.holdings(c)));
  } catch (err) {
    throw new FundsUnread(err);
  }
  const holdings: Partial<Record<ChainKey, Holdings>> = {};
  chains.forEach((c, i) => (holdings[c] = d.inFlight.net(c, read[i])));
  if (!fundsGuard(holdings, chains.length === 2 ? 'both' : chains[0], spend).ok) throw new FundsShort();
}

/** Broadcasts one signed transaction and reports its nonce to the keeper either way. */
async function broadcastOne(d: RunDeps, chain: ChainKey, raw: Hex, nonce: number): Promise<Sent> {
  const sentAtMs = d.now();
  try {
    const hash = await d.signer.broadcast(chain, raw);
    d.nonces.sent(chain, nonce);
    return { hash, sentAtMs, nonce };
  } catch (err) {
    d.nonces.unsent(chain, nonce);
    throw err;
  }
}

type Landed = { kind: 'placed'; order: DemoOrderDTO } | { kind: 'pending'; tx: DemoTxDTO } | { kind: 'failed'; tx: DemoTxDTO };

/**
 * Waits for a broadcast swap's receipt until the request's deadline. Placed: its order. Confirmed without an order:
 * failed, with its hash. No answer in time: pending, with its hash, and its nonce handed back to the keeper (a
 * dropped transaction's nonce is then used again; one still in the mempool is counted by the endpoint).
 */
async function land(d: RunDeps, chain: ChainKey, sent: Sent, side: Side, amountIn: bigint, flight: number): Promise<Landed> {
  const tx: DemoTxDTO = { chain, txHash: sent.hash };
  const placed = d.signer.placedBy(chain, sent.hash, sent.sentAtMs);
  // The spend stops counting as in flight once the chain answers, whenever that is.
  placed.then(
    () => d.inFlight.remove(flight),
    () => d.inFlight.remove(flight),
  );
  const r = await Promise.race([
    placed.then(
      (p) => ({ ok: true as const, p }),
      (e: unknown) => ({ ok: false as const, e }),
    ),
    d.timeout(Math.max(0, d.deadlineMs - d.now())).then(() => ({ late: true as const })),
  ]);
  if ('late' in r) {
    d.nonces.unsent(chain, sent.nonce);
    return { kind: 'pending', tx };
  }
  if (r.ok) return { kind: 'placed', order: orderDTO(r.p, side, amountIn) };
  const e = r.e as Error;
  // A revert or a receipt without the order is final; anything else (an endpoint failing) leaves it unknown.
  if (e?.name === 'SwapReverted' || /placed no order/.test(e?.message ?? '')) return { kind: 'failed', tx };
  d.nonces.unsent(chain, sent.nonce);
  return { kind: 'pending', tx };
}

/** One swap: quoted, protected 4% under the quote, funds checked afresh, signed and sent under the chain's lock. */
async function swapOnce(d: RunDeps, p: { chain: ChainKey; side: Side; amountIn: bigint }): Promise<Landed> {
  const q = await d.signer.quote({ side: p.side, amountIn: p.amountIn });
  const params: SwapParams = { ...p, minOut: minOutFromQuote(q, SLIPPAGE_BPS), deadline: 0 };
  let flight = 0;
  const sent = await d.nonces.withNonce(p.chain, async (nonce) => {
    await freshFunds(d, [p.chain], [p]);
    const s = await broadcastOne(d, p.chain, await d.signer.signSwap(params, nonce), nonce);
    flight = d.inFlight.add(p.chain, p.side, p.amountIn);
    return s;
  });
  try {
    return await land(d, p.chain, sent, p.side, p.amountIn, flight);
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

/** Signs `count` copies of `p` at consecutive nonces, one after another, so a failed one never leaves a gap. */
async function signRun(d: RunDeps, p: SwapParams, first: number, count: number): Promise<Hex[]> {
  const raws: Hex[] = [];
  for (let i = 0; i < count; i++) raws.push(await d.signer.signSwap(p, first + i));
  return raws;
}

type Outcome = { ok: true; sent: Sent; flight: number } | { ok: false };

/**
 * Hands every transaction to the endpoint at once (in nonce order). Accepted ones move the keeper's count up and
 * count as in flight; a refused one moves the count back down to its nonce, so the next click fills that gap.
 */
async function broadcastRun(d: RunDeps, p: SwapParams, raws: Hex[], first: number): Promise<Outcome[]> {
  const chain = p.chain;
  const sentAtMs = d.now();
  const settled = await Promise.allSettled(raws.map((raw) => d.signer.broadcast(chain, raw)));
  const out: Outcome[] = settled.map((s, i) => {
    if (s.status !== 'fulfilled') return { ok: false };
    d.nonces.sent(chain, first + i);
    return { ok: true, sent: { hash: s.value, sentAtMs, nonce: first + i }, flight: d.inFlight.add(chain, p.side, p.amountIn) };
  });
  settled.forEach((s, i) => {
    if (s.status === 'rejected') d.nonces.unsent(chain, first + i);
  });
  return out;
}

/** The second mark of a time, `:SS.mmm`: the same in every time zone. */
const secondMark = (ms: number) => `:${new Date(ms).toISOString().slice(17, 23)}`;

/**
 * Five buys on `buyChain` and five sells on the other chain, timed to seal in one Lasna block so the batch nets them
 * against each other: Unichain's five go at the next whole second + 50 ms, Base's 700 ms later. Each order's minimum
 * fill is quoted as if only its own side cleared, less 4%, so it fills whether or not the other side nets it. Every
 * transaction it broadcast comes back: as an order, or as pending or failed with its hash.
 */
export async function runBurst(d: RunDeps, buyChain: ChainKey, spend: readonly Spend[]): Promise<DemoResultDTO> {
  const sellChain = otherChain(buyChain);
  const same = (isBuy: boolean, amountIn: bigint): MathOrder[] => Array.from({ length: BURST_SIZE - 1 }, () => ({ isBuy, amountIn, minOut: 0n }));
  const [qBuy, qSell] = await Promise.all([
    d.signer.quote({ side: 'buy', amountIn: BUY_IN }, same(true, BUY_IN)),
    d.signer.quote({ side: 'sell', amountIn: SELL_IN }, same(false, SELL_IN)),
  ]);
  const params = {
    [buyChain]: { chain: buyChain, side: 'buy', amountIn: BUY_IN, minOut: minOutFromQuote(qBuy, SLIPPAGE_BPS), deadline: 0 },
    [sellChain]: { chain: sellChain, side: 'sell', amountIn: SELL_IN, minOut: minOutFromQuote(qSell, SLIPPAGE_BPS), deadline: 0 },
  } as Record<ChainKey, SwapParams>;

  let pushedAt = 0;
  // Locks in one fixed order (Base, then Unichain), so two bursts never wait on each other in a circle.
  const sent = await d.nonces.withNonce('base', (nb) =>
    d.nonces.withNonce('unichain', async (nu) => {
      await freshFunds(d, ['base', 'unichain'], spend);
      const [rawBase, rawUni] = await Promise.all([
        signRun(d, params.base, nb, BURST_SIZE),
        signRun(d, params.unichain, nu, BURST_SIZE),
      ]);
      const at = burstSchedule(d.now());
      pushedAt = at.unichainAtMs;
      await sleepUntil(d, at.unichainAtMs);
      const uni = broadcastRun(d, params.unichain, rawUni, nu);
      await sleepUntil(d, at.baseAtMs);
      const base = broadcastRun(d, params.base, rawBase, nb);
      return { unichain: await uni, base: await base };
    }),
  );

  let refused = 0;
  const landed = await Promise.all(
    (['unichain', 'base'] as const).flatMap((chain) =>
      sent[chain].map(async (o) => {
        if (!o.ok) {
          refused++;
          return undefined;
        }
        return land(d, chain, o.sent, params[chain].side, params[chain].amountIn, o.flight);
      }),
    ),
  );
  d.spent('base');
  d.spent('unichain');
  const orders: DemoOrderDTO[] = [];
  const pending: DemoTxDTO[] = [];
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
