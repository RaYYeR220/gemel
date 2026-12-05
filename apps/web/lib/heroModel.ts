// Turns batches and inventory moves, as the data API sends them, into what the hero object plays: each order as a
// bead on its own chain's hoop, the batch's one price, how much netted and how much met the curve, and when each fill
// landed. Pure: no clock, no DOM.
import type { BatchDTO, MoveTraceDTO } from './dto.ts';
import { formatPriceX96, formatUnits18, formatUnits6, splitVolume } from './format.ts';

const Q96 = 2n ** 96n;

export type ChainIx = 0 | 1;
export const CHAIN_IX: Record<'base' | 'unichain', ChainIx> = { base: 0, unichain: 1 };

export interface PlayOrder {
  chain: ChainIx;
  buy: boolean;
  /** Notional in USDC, for the bead's size. */
  usd: number;
  /** Arrival rank within its chain (0 = first). */
  rank: number;
  /** Arrival rank across the batch, 0..1. */
  arr: number;
  orderId: string;
  outcome: string;
  inText: string;
  outText: string;
  latencyMs?: number;
  originTx: string;
}

export interface PlayBatch {
  id: string;
  lasnaBlock: string;
  lasnaTx: string;
  priceText: string;
  orders: PlayOrder[];
  counts: [number, number];
  buyUsd: number;
  sellUsd: number;
  nettedUsd: number;
  curveUsd: number;
  /** Lasna blocks from the clearing contract seeing the batch's fills to clearing them (the most of any fill). */
  blocks?: number;
  /** Median fill time per chain, when the chain had a fill with a measured time. */
  paidMs: [number | undefined, number | undefined];
  /** Latest settle time of the batch's orders (origin-chain block time). */
  settledAtMs?: number;
}

export interface PlayMove {
  id: string;
  asset: 'gETH' | 'USDC';
  from: ChainIx;
  to: ChainIx;
  amountText: string;
  /** Burn to landing, ms. */
  ms?: number;
  /** The played batch it followed, when it came within a few Lasna blocks of one. */
  afterBatchId?: string;
  landedAtMs?: number;
}

const priceNum = (priceX96: string): number => Number((BigInt(priceX96) * 10n ** 14n) / Q96) / 100;

function med(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.ceil(s.length / 2) - 1];
}

export function playBatch(b: BatchDTO): PlayBatch {
  const p = priceNum(b.priceX96);
  const sorted = [...b.orders].sort((a, z) => a.originTsMs - z.originTsMs || Number(a.orderId) - Number(z.orderId));
  const ranks = [0, 0];
  const orders: PlayOrder[] = sorted.map((o, i) => {
    const chain = CHAIN_IX[o.chain];
    const usd = o.isBuy ? Number(o.amountIn) / 1e6 : (Number(o.amountIn) / 1e18) * p;
    const filled = o.outcome === 'filled';
    return {
      chain,
      buy: o.isBuy,
      usd,
      rank: ranks[chain]++,
      arr: sorted.length > 1 ? i / (sorted.length - 1) : 0,
      orderId: o.orderId,
      outcome: o.outcome,
      inText: o.isBuy ? `${formatUnits6(o.amountIn)} USDC` : `${formatUnits18(o.amountIn)} gETH`,
      outText: filled ? (o.isBuy ? `${formatUnits18(o.amountOut)} gETH` : `${formatUnits6(o.amountOut)} USDC`) : '',
      ...(o.latencyMs !== undefined ? { latencyMs: o.latencyMs } : {}),
      originTx: o.originTx,
    };
  });
  const { nettedQuote, ammQuote } = splitVolume(b);
  const buyUsd = orders.filter((o) => o.buy && o.outcome === 'filled').reduce((s, o) => s + o.usd, 0);
  const sellUsd = orders.filter((o) => !o.buy && o.outcome === 'filled').reduce((s, o) => s + o.usd, 0);
  const blocks = b.orders
    .filter((o) => o.outcome === 'filled' && o.seen)
    .map((o) => Number(BigInt(b.lasnaBlock) - BigInt(o.seen!.lasnaBlock)));
  const paid = (c: ChainIx) => med(orders.filter((o) => o.chain === c && o.latencyMs !== undefined).map((o) => o.latencyMs!));
  const settled = b.orders.map((o) => o.settle?.tsMs).filter((x): x is number => typeof x === 'number');
  return {
    id: b.batchId,
    lasnaBlock: b.lasnaBlock,
    lasnaTx: b.lasnaTx,
    priceText: formatPriceX96(b.priceX96),
    orders,
    counts: [orders.filter((o) => o.chain === 0).length, orders.filter((o) => o.chain === 1).length],
    buyUsd,
    sellUsd,
    nettedUsd: Math.max(0, Number(nettedQuote) / 1e6),
    curveUsd: Math.abs(Number(ammQuote)) / 1e6,
    ...(blocks.length ? { blocks: Math.max(...blocks) } : {}),
    paidMs: [paid(0), paid(1)],
    ...(settled.length ? { settledAtMs: Math.max(...settled) } : {}),
  };
}

/** The batches worth playing (those that carried orders), oldest first. */
export function playList(batches: BatchDTO[]): PlayBatch[] {
  return batches
    .filter((b) => b.orders.length > 0)
    .sort((a, z) => Number(BigInt(a.batchId) - BigInt(z.batchId)))
    .map(playBatch);
}

/** How many Lasna blocks after a batch a move may be planned and still count as following it. */
const MOVE_WINDOW_BLOCKS = 6n;

export function playMoves(moves: MoveTraceDTO[], batches: PlayBatch[]): PlayMove[] {
  return moves
    .filter((m) => m.status !== 'failed')
    .map((m) => {
      const req = BigInt(m.requestedLasnaBlock);
      let after: PlayBatch | undefined;
      for (const b of batches) {
        const lb = BigInt(b.lasnaBlock);
        if (lb <= req && req - lb <= MOVE_WINDOW_BLOCKS && (!after || lb > BigInt(after.lasnaBlock))) after = b;
      }
      return {
        id: m.id,
        asset: m.asset,
        from: CHAIN_IX[m.fromChain],
        to: CHAIN_IX[m.toChain],
        amountText: m.asset === 'gETH' ? `${formatUnits18(m.amount)} gETH` : `${formatUnits6(m.amount)} USDC`,
        ...(m.latencyMs !== undefined ? { ms: m.latencyMs } : {}),
        ...(after ? { afterBatchId: after.id } : {}),
        ...(m.inTsMs !== undefined ? { landedAtMs: m.inTsMs } : {}),
      };
    })
    .sort((a, z) => Number(BigInt(a.id) - BigInt(z.id)));
}
