// The live plain-pool slice, drawn from results/control-slice.json. Every number is read from the file; the sentences
// are fixed and only their numbers move. A caveat that depends on the data (a missed target, a pair dropped by a
// conservative rule) appears only when the data says so.
import { getAddress } from 'viem';
import { explorerAddress, explorerTx, POOL_MANAGER, type ChainKey, type ControlSliceResult, type Hex } from '@gemel/sdk';
import type { Block } from './blocks.ts';

const NAME: Record<ChainKey, string> = { base: 'Base', unichain: 'Unichain' };
const short = (h: string) => `${h.slice(0, 10)}…`;
const tx = (c: ChainKey, h: Hex | null): string => (h ? `[${short(h)}](${explorerTx(c, h)})` : '–');
const usdc = (raw: bigint | number, places = 6): string => (Number(raw) / 10 ** places).toString();
const bps1 = (v: number): string => v.toFixed(1);
const rounded = (v: number, step: number): string => (Math.round(v / step) * step).toLocaleString('en-US');

/** `analysis` is free-form in the schema; read one number from it or fail loudly. */
function analysisNum(s: ControlSliceResult, path: string[]): number {
  let v: unknown = s.analysis;
  for (const k of path) v = (v as Record<string, unknown> | undefined)?.[k];
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  if (typeof v !== 'number') throw new Error(`results/control-slice.json: analysis.${path.join('.')} is missing`);
  return v;
}
/** Discarded pairs whose two Gemel orders in fact filled in one batch at no cost: dropped only by the run-time rule. */
export function conservativelyDropped(s: ControlSliceResult): number[] {
  return s.discarded
    .filter((d) => d.gemel.base.outcome === 'filled' && d.gemel.uni.outcome === 'filled' && d.gemel.base.batchId !== null && d.gemel.base.batchId === d.gemel.uni.batchId && d.gemel.base.costBps === 0 && d.gemel.uni.costBps === 0)
    .map((d) => d.index);
}

/** The reviewed one-paragraph statement, with its numbers. */
export function sliceHeadline(s: ControlSliceResult): string {
  const kept = s.summary.keptPairs;
  const run = Number(s.inputs.pairsRun);
  const first = s.pairs[0];
  if (!first || kept !== s.pairs.length || !Number.isInteger(run)) throw new Error('results/control-slice.json: pairs and summary disagree');
  const size = usdc(BigInt(first.sizes.buyQuoteIn));
  const depth = Math.round(analysisNum(s, ['controlVirtualQuotePerPoolRaw']) / 1e6);
  const share = Math.round(analysisNum(s, ['tradeShareOfControlPoolPct']));
  const control = Math.round(s.summary.controlCostBpsMean ?? NaN);
  const gap = rounded(s.summary.controlGapBpsMean ?? NaN, 10);
  const netted = s.pairs.every((p) => p.gemel.costBps.every((c) => c === 0));
  const ours = netted ? 'netted inside Gemel at the mid with no price impact and no fee' : `cleared in Gemel at a mean cost of ${bps1(s.summary.gemelCostBpsMean ?? NaN)} bps`;
  const ref = s.analysis.replayReference as { nettedShareOfGemelVolumePct: number; sameFeeEdgeBpsFirstSwapDepth: number };
  const edge = ref.sameFeeEdgeBpsFirstSwapDepth;
  const edgeText = edge < 1 ? 'under 1 bps' : `about ${edge.toFixed(1)} bps`;
  return (
    `In a live side-by-side on Base and Unichain Sepolia, ${kept} pairs of equal-size opposite cross-chain orders (one trader, ${size} USDC each way) ${ours}, ` +
    `while the same trades on two plain Uniswap v4 pools holding the same total depth (about ${depth} USDC each, so each trade moved its pool about ${share}%) ` +
    `cost about ${control} bps and opened a gap of about ${gap} bps until an arbitrageur closed it. ` +
    `This is Gemel's best case, since it needs opposite flow arriving together (${s.summary.discardedPairs} of ${run} attempted pairs did not clear together and are excluded); ` +
    `on replayed real flow only about ${Math.round(ref.nettedShareOfGemelVolumePct)}% of volume nets, and Gemel's edge over equally split pools at the same fee is ${edgeText}.`
  );
}

/** What the slice did not do, and what its loss figure covers. */
export function sliceCaveats(s: ControlSliceResult): string[] {
  const kept = s.summary.keptPairs;
  const out: string[] = [];
  if (!s.keptMet) {
    const why = /^lREACT budget/.test(s.stoppedBecause) ? 'it stopped when its lREACT budget ran out' : s.stoppedBecause;
    out.push(`The run aimed for ${s.targetKept} kept pairs and kept ${kept}: ${why}. ${kept} pairs show the effect; they are not a distribution.`);
  }
  const lossRaw = analysisNum(s, ['lpLoss', 'perPairQuoteRaw']);
  const lossBps = analysisNum(s, ['lpLoss', 'bpsOfCombinedQuoteReserves']);
  out.push(
    `Plain-pool LPs lost about ${(lossRaw / 1e6).toFixed(4)} USDC per pair to the arbitrage step (${bps1(lossBps)} bps of the two pools' combined quote-side reserves). ` +
      `That counts the arbitrage step only, before the fees the pools earned on the trader's swaps, and Gemel's own equivalent is zero only because these pairs netted. It is not a comparison of LP returns.`,
  );
  const d = s.analysis.controlCostDriftBps as { firstKeptPairLegs: number[]; lastKeptPairLegs: number[] };
  const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  out.push(
    `The pairs are not independent: the pools were never reset between them, and the plain pools' cost drifted from ${mean(d.firstKeptPairLegs).toFixed(2)} to ${mean(d.lastKeptPairLegs).toFixed(2)} bps from the first kept pair to the last. ` +
      `${s.pilots.length} pilot pairs ran on the same pools before the recorded run and are left out.`,
  );
  const dropped = conservativelyDropped(s);
  if (dropped.length)
    out.push(
      `${dropped.length === 1 ? 'One discarded pair (pair' : 'Discarded pairs (pairs'} ${dropped.join(', ')}) ${dropped.length === 1 ? 'was' : 'were'} dropped at run time before both orders had been seen filled; a later trace shows both filled in one batch at 0 bps. ${dropped.length === 1 ? 'It stays' : 'They stay'} out as recorded, the conservative choice.`,
    );
  return out;
}

function poolTable(s: ControlSliceResult): string {
  const pools = s.inputs.controlPools as Record<ChainKey, { poolId: string }>;
  const rows = (['base', 'unichain'] as const).map((c) => `| ${NAME[c]} | \`${pools[c].poolId}\` <!-- pool id --> | [\`${getAddress(POOL_MANAGER[c])}\`](${explorerAddress(c, getAddress(POOL_MANAGER[c]))}) |`);
  return ['| plain pool on | pool id | PoolManager |', '|---|---|---|', ...rows].join('\n');
}

/** Gemel's two orders, the plain pools' two swaps and the arbitrage legs of one pair. Arbitrage order: buy on the cheaper pool, sell on the richer; the pair buys on Base and sells on Unichain, so Unichain is cheaper. */
function pairCells(p: ControlSliceResult['pairs'][number]): { gemelBase: string; gemelUni: string; controlBase: string; controlUni: string; arb: string } {
  const [buy, sell] = p.control.arb?.txs ?? [];
  return {
    gemelBase: `${tx('base', p.gemel.base.originTx)} → ${tx('base', p.gemel.base.settleTx)}`,
    gemelUni: `${tx('unichain', p.gemel.uni.originTx)} → ${tx('unichain', p.gemel.uni.settleTx)}`,
    controlBase: tx('base', p.control.baseTx),
    controlUni: tx('unichain', p.control.uniTx),
    arb: buy && sell ? `${tx('unichain', buy)}, ${tx('base', sell)}` : '–',
  };
}

export const controlSlice: Block = ({ results: { controlSlice: s } }) => {
  if (!s) return null;
  const first = s.pairs[0];
  if (!first) return null;
  const c = pairCells(first);
  return [
    sliceHeadline(s),
    '',
    ...sliceCaveats(s).map((x) => `- ${x}`),
    '',
    'The two plain pools, no hook, 0.30% fee, each holding half of Gemel\'s reserves at deploy time:',
    '',
    poolTable(s),
    '',
    `One recorded pair (pair ${first.index}): Gemel orders on Base ${c.gemelBase} and on Unichain ${c.gemelUni}; the same trades on the plain pools ${c.controlBase} and ${c.controlUni}; the arbitrage ${c.arb}. Every kept pair is listed in [PROOF.md](PROOF.md#plain-pools-side-by-side).`,
  ].join('\n');
};

/** One row per kept pair; every transaction is linked so proof:check reads its receipt. */
export const controlSliceTxs: Block = ({ results: { controlSlice: s } }) => {
  if (!s) return null;
  const rows = s.pairs.map((p) => {
    const c = pairCells(p);
    return `| ${p.index} | ${c.gemelBase} | ${c.gemelUni} | ${p.gemel.costBps.map(bps1).join(' / ')} | ${c.controlBase} | ${c.controlUni} | ${p.control.costBps.map(bps1).join(' / ')} | ${rounded(p.control.gapBpsAfter, 1)} | ${c.arb} |`;
  });
  return [
    '| pair | Gemel on Base: order → settle | Gemel on Unichain: order → settle | Gemel cost (bps, buy / sell) | plain pool, Base | plain pool, Unichain | plain-pool cost (bps, buy / sell) | gap after (bps) | arbitrage: Unichain buy, Base sell |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows,
  ].join('\n');
};
