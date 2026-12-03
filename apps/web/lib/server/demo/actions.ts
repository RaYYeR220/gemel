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
import type { ControlResultDTO, CustodyDTO, DemoAction, DemoOrderDTO, DemoResultDTO, DrainRefusalDTO } from '@/lib/dto';
import { SIGNER_FLOOR, type GuardInput, type Spend } from './guard.ts';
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

/**
 * Which chain buys in a burst (the other sells): Base, as the demo is described, unless only the reverse is
 * affordable for the signer.
 */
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
  // Twice the curve's whole USDC side can still not buy out its gETH; past that, no buy is big enough.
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

/** What a click on `action` would do now, decided from the pool's state and the signer's balances. */
export type Plan =
  | { kind: 'swap'; chain: ChainKey; side: Side; spend: Spend[] }
  | { kind: 'burst'; buyChain: ChainKey; spend: Spend[] }
  | { kind: 'drain'; sizing: DrainSizing & { amountIn: bigint }; spend: Spend[] }
  | { kind: 'drain-refused'; body: Omit<DrainRefusalDTO, 'lastMove'>; sizing?: DrainSizing }
  | { kind: 'control' };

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
      const body = (error: DrainRefusalDTO['error'], needUsdc?: bigint): Omit<DrainRefusalDTO, 'lastMove'> => ({
        error,
        ...(needUsdc !== undefined ? { needUsdc: needUsdc.toString() } : {}),
        capUsdc: config.drainMaxUsdc.toString(),
        signerUsdc: signerUsdc.toString(),
        custody: custodyOf(status),
        baseShareBps: sizing.baseShareBps,
        watermarkBps: WATERMARK_BPS,
      });
      if ('notNeeded' in sizing) return { kind: 'drain-refused', body: body('drain-not-needed') };
      const { amountIn } = sizing;
      if (amountIn === undefined || amountIn > config.drainMaxUsdc || amountIn > signerUsdc) {
        return { kind: 'drain-refused', body: body('drain-over-cap', amountIn), sizing };
      }
      return { kind: 'drain', sizing: { ...sizing, amountIn }, spend: [{ chain: 'base', side: 'buy', amountIn }] };
    }
    case 'control':
      return { kind: 'control' };
  }
}

// ---------------------------------------------------------------- the plain pools

/** The plain-pool side of the demo: the same swap on a pool without Gemel, and one arbitrage step after it. */
export interface ControlPort {
  swap(chain: ChainKey, side: Side, amountIn: bigint): Promise<Hex>;
  /** The price gap between the two plain pools, in basis points. */
  prices(): Promise<{ gapBps: number }>;
  /** One arbitrage step across the two plain pools: its transactions and its profit in raw USDC. */
  arbStep(): Promise<{ txs: Hex[]; profitQuote: bigint }>;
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

export interface RunDeps {
  signer: DemoSigner;
  nonces: NonceKeeper;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The signer's balances changed on `chain`: read them afresh next time. */
  spent: (chain: ChainKey) => void;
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

/** Broadcasts one signed transaction and reports its nonce to the keeper either way. */
async function broadcastOne(d: RunDeps, chain: ChainKey, raw: Hex, nonce: number): Promise<Sent> {
  const sentAtMs = d.now();
  try {
    const hash = await d.signer.broadcast(chain, raw);
    d.nonces.sent(chain, nonce);
    return { hash, sentAtMs, nonce };
  } catch (err) {
    d.nonces.unsent(chain);
    throw err;
  }
}

/** One swap at the demo size: quoted, protected 4% under the quote, signed and sent under the chain's lock. */
async function swapOnce(d: RunDeps, p: { chain: ChainKey; side: Side; amountIn: bigint }, extra: readonly MathOrder[] = []) {
  const q = await d.signer.quote({ side: p.side, amountIn: p.amountIn }, extra);
  const params: SwapParams = { ...p, minOut: minOutFromQuote(q, SLIPPAGE_BPS), deadline: 0 };
  const sent = await d.nonces.withNonce(p.chain, async (nonce) => broadcastOne(d, p.chain, await d.signer.signSwap(params, nonce), nonce));
  try {
    return orderDTO(await d.signer.placedBy(p.chain, sent.hash, sent.sentAtMs), p.side, p.amountIn);
  } finally {
    d.spent(p.chain);
  }
}

export async function runSwap(d: RunDeps, action: 'swap-base' | 'swap-unichain', chain: ChainKey, side: Side): Promise<DemoResultDTO> {
  return { action, orders: [await swapOnce(d, { chain, side, amountIn: amountFor(side) })] };
}

export async function runDrain(d: RunDeps, amountIn: bigint): Promise<DemoResultDTO> {
  return { action: 'drain-base', orders: [await swapOnce(d, { chain: 'base', side: 'buy', amountIn })] };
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

type Outcome = { ok: true; sent: Sent } | { ok: false; error: unknown };

/** Hands every transaction to the endpoint at once (in nonce order); a failure makes the next click re-read the nonce. */
async function broadcastRun(d: RunDeps, chain: ChainKey, raws: Hex[], first: number): Promise<Outcome[]> {
  const sentAtMs = d.now();
  const settled = await Promise.allSettled(raws.map((raw) => d.signer.broadcast(chain, raw)));
  const out: Outcome[] = settled.map((s, i) =>
    s.status === 'fulfilled' ? { ok: true, sent: { hash: s.value, sentAtMs, nonce: first + i } } : { ok: false, error: s.reason },
  );
  for (const o of out) if (o.ok) d.nonces.sent(chain, o.sent.nonce);
  if (out.some((o) => !o.ok)) d.nonces.unsent(chain);
  return out;
}

/** The second mark of a time, `:SS.mmm`: the same in every time zone. */
const secondMark = (ms: number) => `:${new Date(ms).toISOString().slice(17, 23)}`;

/**
 * Five buys on `buyChain` and five sells on the other chain, timed to seal in one Lasna block so the batch nets them
 * against each other: Unichain's five go at the next whole second + 50 ms, Base's 700 ms later. Each order's minimum
 * fill is quoted as if only its own side cleared, less 4%, so it fills whether or not the other side nets it.
 */
export async function runBurst(d: RunDeps, buyChain: ChainKey): Promise<DemoResultDTO> {
  const sellChain = otherChain(buyChain);
  const same = (isBuy: boolean, amountIn: bigint): MathOrder[] => Array.from({ length: BURST_SIZE - 1 }, () => ({ isBuy, amountIn, minOut: 0n }));
  const [qBuy, qSell] = await Promise.all([
    d.signer.quote({ side: 'buy', amountIn: BUY_IN }, same(true, BUY_IN)),
    d.signer.quote({ side: 'sell', amountIn: SELL_IN }, same(false, SELL_IN)),
  ]);
  const params: Record<ChainKey, SwapParams> = {
    [buyChain]: { chain: buyChain, side: 'buy', amountIn: BUY_IN, minOut: minOutFromQuote(qBuy, SLIPPAGE_BPS), deadline: 0 },
    [sellChain]: { chain: sellChain, side: 'sell', amountIn: SELL_IN, minOut: minOutFromQuote(qSell, SLIPPAGE_BPS), deadline: 0 },
  } as Record<ChainKey, SwapParams>;

  let pushedAt = 0;
  // Locks in one fixed order (Base, then Unichain), so two bursts never wait on each other in a circle.
  const sent = await d.nonces.withNonce('base', (nb) =>
    d.nonces.withNonce('unichain', async (nu) => {
      const [rawBase, rawUni] = await Promise.all([
        signRun(d, params.base, nb, BURST_SIZE),
        signRun(d, params.unichain, nu, BURST_SIZE),
      ]);
      const at = burstSchedule(d.now());
      pushedAt = at.unichainAtMs;
      await sleepUntil(d, at.unichainAtMs);
      const uni = broadcastRun(d, 'unichain', rawUni, nu);
      await sleepUntil(d, at.baseAtMs);
      const base = broadcastRun(d, 'base', rawBase, nb);
      return { unichain: await uni, base: await base };
    }),
  );

  const failures: string[] = [];
  const placed = await Promise.all(
    (['unichain', 'base'] as const).flatMap((chain) =>
      sent[chain].map(async (o) => {
        if (!o.ok) {
          failures.push(`${chain} send refused`);
          return undefined;
        }
        try {
          return orderDTO(await d.signer.placedBy(chain, o.sent.hash, o.sent.sentAtMs), params[chain].side, params[chain].amountIn);
        } catch {
          failures.push(`${chain} ${o.sent.hash} placed no order`);
          return undefined;
        }
      }),
    ),
  );
  d.spent('base');
  d.spent('unichain');
  const orders = placed.filter((o): o is DemoOrderDTO => o !== undefined);
  let note =
    buyChain === 'base'
      ? `Unichain sells pushed at ${secondMark(pushedAt)}, Base buys ${BURST_BASE_LAG_MS} ms later, so both reach the same Lasna block.`
      : `Unichain buys pushed at ${secondMark(pushedAt)}, Base sells ${BURST_BASE_LAG_MS} ms later (the signer is short of USDC on Base, so the sides are swapped).`;
  if (failures.length) note += ` ${failures.length} of ${BURST_SIZE * 2} did not place an order.`;
  return { action: 'burst', orders, note };
}
