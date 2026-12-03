// The block registry: each block is a pure function from the committed results to Markdown. Every number is read from
// a results file; the sentences are fixed and only their numbers move.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { explorerAddress, explorerTx, type ChainKey, type LatencyPath, type LatencyResult, type RealGapResult, type ReplayResult } from '@gemel/sdk';
import { LABEL, chainOf, link, sec } from '../latency/render.ts';
import { PATHS, percentile } from '../latency/summary.ts';
import { type Results, RESULT_FILES } from './inputs.ts';
import { archLpFootnote, archMovesFootnotes, proofLp, proofMoves, proofNegatives, safety } from './proof-blocks.ts';

export const NOT_MEASURED = '_not measured yet_';

export interface Deployments {
  base?: Record<string, unknown>;
  unichain?: Record<string, unknown>;
  lasna?: Record<string, unknown>;
}
export interface Ctx {
  results: Results;
  deployments: Deployments;
  /** The chain of the mainnet swap behind real-gap.json's widest second, looked up in the tape that file names. */
  maxGapTradeChain?: ChainKey;
}
/** A block renders to Markdown, or to `null` when its input is not there yet. */
export type Block = (ctx: Ctx) => string | null;

export function loadDeployments(root: string): Deployments {
  const read = (f: string) => {
    const p = join(root, 'contracts/deployments', f);
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>) : undefined;
  };
  return { base: read('84532.json'), unichain: read('1301.json'), lasna: read('lasna.json') };
}

/** The chain of the swap behind the widest second, from the tape `realGap.inputs.tape` names; unknown when it is absent. */
export function maxGapTradeChainOf(root: string, g: RealGapResult | undefined): ChainKey | undefined {
  const tape = g?.inputs.tape;
  if (!g || typeof tape !== 'string' || !existsSync(join(root, tape))) return undefined;
  const { trades } = JSON.parse(readFileSync(join(root, tape), 'utf8')) as { trades?: { tx: string; chain: ChainKey }[] };
  return trades?.find((t) => t.tx.toLowerCase() === g.maxGap.tradeTx.toLowerCase())?.chain;
}

/** Seconds without trailing zeros: 2400 → "2.4". */
const secPlain = (ms: number): string => `${Number((ms / 1000).toFixed(2))}`;
const bps = (v: number): string => v.toFixed(2);
const usd = (v: number): string => v.toFixed(2);
const utc = (s: number) => new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const hoursNum = (w: { fromSec: number; toSec: number }): number => Number(((w.toSec - w.fromSec) / 3600).toFixed(1));
const NETWORK: Record<ChainKey, string> = { base: 'Base', unichain: 'Unichain' };

/** Median fill time over every complete sample on a chain (solo and netted), nearest rank, as the latency doc computes it. */
export function chainMedian(l: LatencyResult, chain: ChainKey): { p50Ms: number; n: number } | null {
  const ms = l.samples.filter((x) => x.chain === chain).map((x) => x.latencyMs).sort((x, y) => x - y);
  return ms.length ? { p50Ms: percentile(ms, 50), n: ms.length } : null;
}

const tagline: Block = ({ results: { latency: l } }) => {
  const b = l && chainMedian(l, 'base');
  const u = l && chainMedian(l, 'unichain');
  if (!b || !u) return null;
  return (
    `One Uniswap v4 pool on Base and Unichain, cleared by one reactive contract. A swap on either chain is batched with the other chain's orders in the next Reactive block, priced once, and paid on its own chain by callback: ` +
    `median ${secPlain(b.p50Ms)} s on Base, ${secPlain(u.p50Ms)} s on Unichain, over ${b.n + u.n} testnet orders. No keeper, relayer or server of ours.`
  );
};

/** The organisers' page, the source for the block time Reactive ran before Omni. */
export const BUILDATHON_PAGE = 'https://dorahacks.io/hackathon/reactive-omni-buildathon/detail';
const WORD: Record<number, string> = { 1: 'one', 2: 'two', 3: 'three' };

/** Why the product needs Omni: the batch is the block. Block time and seen-to-cleared from the latency run, the legacy
 *  block time from its context, the LP-loss ratio from the model. */
const whyOmni: Block = ({ results: { latency: l, omniAb: o } }) => {
  if (!l || !o) return null;
  const now = l.lasna.blockSec?.medianSec;
  const blocks = l.lasna.seenToClearBlocks.p50;
  const legacy = l.context.legacyBlockSec;
  if (now === undefined || blocks === null) return null;
  const n = WORD[blocks] ?? `${blocks}`;
  return (
    `**Why Reactive Omni:** the batch *is* the Reactive block. On ~${now} s blocks an order clears ${n} Lasna block${blocks === 1 ? '' : 's'} after Reactive sees it. ` +
    `On the ~${legacy} s blocks Reactive ran before Omni ([buildathon page](${BUILDATHON_PAGE})), every fill would wait ≥ ${legacy - now} s longer, ` +
    `and, simulated on real 1-second ETH prices, LPs lose ${o.model.headline.ratio.toFixed(2)}× as much to arbitrage.`
  );
};

/** What the trader's own client saw: from handing over the signed swap to seeing the fill, per chain. */
const latencyClient: Block = ({ results: { latency: l } }) => {
  const c = l?.client;
  if (!c) return null;
  const by = (k: ChainKey) => c.byChain?.[k];
  const b = by('base');
  const u = by('unichain');
  if (!b || !u || b.p50Ms === null || u.p50Ms === null) return null;
  return (
    `Client wall clock, from handing the signed swap to the RPC to seeing the fill (polling every ${c.pollMs} ms over public endpoints): ` +
    `Base p50 ${sec(b.p50Ms)}, p95 ${sec(b.p95Ms)} (n ${b.n}); Unichain p50 ${sec(u.p50Ms)}, p95 ${sec(u.p95Ms)} (n ${u.n}).`
  );
};

/** The limits that carry numbers: inventory move times, the pool's size, and what an order costs on Reactive. */
const limitsMeasured: Block = ({ results: { moves: m, latency: l } }) => {
  const lines: string[] = [];
  const done = m?.moves.filter((x) => x.burnToLandMs !== undefined) ?? [];
  if (done.length) {
    const kinds = done.map((x) => `${sec(x.burnToLandMs!)} for ${x.kind === 'gETH' ? 'a gETH teleport' : 'a USDC move over CCTP'}`);
    lines.push(
      `- **Inventory moves take seconds.** Burn to landing took ${kinds.join(' and ')} (one move each, [PROOF.md](PROOF.md#inventory-moves)). An order that waits for inventory waits that long.`,
    );
  }
  const before = m?.policy.before as { reserves?: { base?: unknown; quote?: unknown }; midPriceX96?: unknown } | undefined;
  const r = before?.reserves;
  const mid = before?.midPriceX96;
  if (r && typeof r.base === 'string' && typeof r.quote === 'string' && typeof mid === 'string') {
    const quote = Number(BigInt(r.quote)) / 1e6;
    const baseInQuote = Number((BigInt(r.base) * BigInt(mid)) >> 96n) / 1e6;
    lines.push(
      `- **A small testnet pool.** The curve held ${quote.toFixed(2)} USDC and ${(Number(BigInt(r.base)) / 1e18).toFixed(6)} gETH, about $${Math.round(quote + baseInQuote)} at its own price, when the inventory-move run started, so demo trades move the price visibly.`,
    );
  }
  if (l?.lreact && l.lreact.perOrder !== null) {
    lines.push(`- **Every order costs Reactive gas.** The clearing contract spent ≈${l.lreact.perOrder!.toFixed(3)} lREACT per order over ${l.lreact.orders} orders of the latency run. If its balance runs out, nothing new is processed until it is topped up.`);
  }
  return lines.length ? lines.join('\n') : null;
};

const latencyHeadline: Block = ({ results: { latency: l } }) => {
  if (!l) return null;
  const lines = PATHS.filter((p) => l.paths[p].n > 0).map((p) => {
    const x = l.paths[p];
    let tail = '';
    if (x.p95Ms !== null) {
      tail = x.tail
        ? `, p95 ${sec(x.p95Ms)} (a single batch of ${x.tail.orderIds.length} orders; ${sec(x.tail.p95WithoutMs)} without it)`
        : `, p95 ${sec(x.p95Ms)}`;
    }
    return `- ${LABEL[p]}: p50 ${sec(x.p50Ms)}${tail} (n ${x.n}, ${x.resolutionMs} ms resolution)`;
  });
  const blocks = l.lasna.seenToClearBlocks.p50;
  const reactive = blocks === null ? '' : `\n\n${blocks} Lasna block${blocks === 1 ? '' : 's'} from seen to cleared.`;
  return `${lines.join('\n')}${reactive}`;
};

/** path · n · p50 · p95 · p99 · resolution. */
export const latencyTableOf = (l: LatencyResult): string =>
  [
    '| path | n | p50 | p95 | p99 | resolution |',
    '|---|---|---|---|---|---|',
    ...PATHS.map((p) => {
      const x = l.paths[p];
      return `| ${LABEL[p]} | ${x.n} | ${sec(x.p50Ms)} | ${sec(x.p95Ms)} | ${sec(x.p99Ms)} | ${x.resolutionMs} ms |`;
    }),
  ].join('\n');
const latencyTable: Block = ({ results: { latency: l } }) => (l ? latencyTableOf(l) : null);

const realGap: Block = ({ results: { realGap: g } }) => {
  if (!g) return null;
  const h = hoursNum(g.window);
  return `Today's real Base and Unichain WETH/USDC pools averaged ${bps(g.twGapBps)} bps apart over ${h} hour${h === 1 ? '' : 's'} (${utc(g.window.fromSec)} to ${utc(g.window.toSec)}).`;
};

const MAINNET_TX: Record<ChainKey, string> = { base: 'https://basescan.org/tx/', unichain: 'https://uniscan.xyz/tx/' };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** 165634127735 (E8) becomes "$1,656.34". */
const dollars = (e8: number): string => `$${(e8 / 1e8).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The widest second of the real tape, dearer chain first; the swap behind it is linked when the tape names its chain. */
const realGapMax: Block = ({ results: { realGap: g }, maxGapTradeChain }) => {
  if (!g) return null;
  const m = g.maxGap;
  const d = new Date(m.ts * 1000);
  const when = `${d.toISOString().slice(11, 19)} UTC on ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  const uniDearer = m.uniPriceE8 >= m.basePriceE8;
  const hi = uniDearer ? { name: 'Unichain', e8: m.uniPriceE8 } : { name: 'Base', e8: m.basePriceE8 };
  const lo = uniDearer ? { name: 'Base', e8: m.basePriceE8 } : { name: 'Unichain', e8: m.uniPriceE8 };
  const h = hoursNum(g.window);
  const swap = maxGapTradeChain ? ` ([the swap behind it](${MAINNET_TX[maxGapTradeChain]}${m.tradeTx}))` : '';
  return (
    `At ${when}, ETH traded at ${dollars(hi.e8)} on ${hi.name} while ${lo.name} paid ${dollars(lo.e8)}: a ${bps(m.gapBps)} bps gap ` +
    `between two pools of the same pair, the widest second in ${h} hour${h === 1 ? '' : 's'} of real mainnet swaps${swap}.`
  );
};

const scenarioOf = (r: ReplayResult, depth: string, feePips: number) =>
  r.scenarios.find((s) => s.depth === depth && s.feePips === feePips && s.control.split === 'depth');
const tier = (feePips: number): string => `${(feePips / 10_000).toFixed(2)}%`;
/** 0.853 becomes "85/15". */
const splitOf = (baseShare: number): string => `${Math.round(baseShare * 100)}/${100 - Math.round(baseShare * 100)}`;

/** The reviewed replay claims. The thin-depth (median-tenth) level is never quoted. */
const replayTable: Block = ({ results: { replay: r } }) => {
  if (!r) return null;
  const depth = r.depth.label;
  const fee = r.control.feePips;
  const g = r.costVsOwnMidBps.gemel.mean;
  const c = r.costVsOwnMidBps.control.mean;
  const medium = scenarioOf(r, 'median', fee);
  const modeled = r.scenarios.find((s) => s.depth === depth && s.control.split === 'depth' && s.feePips !== fee);
  if (!medium || !modeled) return null;
  const d = c - g;
  const dm = medium.costVsOwnMidBps.control.mean - medium.costVsOwnMidBps.gemel.mean;
  const cow = (r.cow.matchedVolumeShare * 100).toFixed(1);
  const word = (v: number) => (v >= 0 ? 'cheaper' : 'dearer');
  const first =
    `Same ${tier(fee)} fee, replayed on the contracts against each venue's own start-of-second price: Gemel cost traders ${bps(g)} bps vs ${bps(c)} bps for two pools split ${splitOf(r.control.baseShare)} like the real ones, ` +
    `${bps(Math.abs(d))} bps ${word(d)} (${depth} depth; ${bps(Math.abs(dm))}${dm >= 0 ? '' : ' dearer'} at ${medium.depth} depth), from netting ${cow}% of volume inside batches.`;
  const x = g - modeled.costVsOwnMidBps.control.mean;
  const second =
    `On fees alone, today's ${tier(modeled.feePips)} Base and Unichain pools are ~${bps(Math.abs(x))} bps ${word(x)} than Gemel at ${tier(fee)}. ` +
    `Gemel at ${tier(modeled.feePips)} (modeled, not replayed) is ${bps(modeled.costVsOwnMidBps.gemel.mean)} vs ${bps(modeled.costVsOwnMidBps.control.mean)} bps.`;
  const lpG = r.lp.gemelPnlVsHoldBps;
  const lpC = r.lp.controlPnlVsHoldBps;
  const less = lpG < lpC ? ((lpC - lpG) / Math.max(Math.abs(lpG), Math.abs(lpC)) < 0.1 ? 'slightly less than' : 'less than') : 'at least as much as';
  const third = `Gemel LPs earned ${less} the control's: ${lpG.toFixed(3)} vs ${lpC.toFixed(3)} bps vs hold over the ${hoursNum(r.window)} hours.`;
  return [first, '', second, '', third].join('\n');
};

const omniAb: Block = ({ results: { omniAb: o } }) => {
  if (!o) return null;
  const h = o.model.headline;
  return `Batching every ${h.toDtSec} s instead of every ${h.fromDtSec} s raises LP loss to arbitrage ${h.ratio.toFixed(2)}× ($${usd(h.fromUsdPerDayPer1M)} → $${usd(h.toUsdPerDayPer1M)} per $1M per day; simulated on real 1-second ETH prices; the closed-form model (Milionis et al. 2023) says ${o.model.ratio7to1.analytic.toFixed(2)}×).`;
};

/** Present-but-unrendered results: named, with their provenance, until their own renderer lands. */
const pending =
  (key: 'controlSlice'): Block =>
  ({ results }) => {
    const r = results[key];
    return r ? `Measured: \`${RESULT_FILES[key]}\` (generated ${r.generatedAt}, code ${r.gitSha.slice(0, 7)}).` : null;
  };

const num = (n: number): string => n.toLocaleString('en-US');

/** One clearing per reaction: the worst clearing the tests measure and the worst live batch, against Reactive's cap. */
const gas: Block = ({ results: { gas: g } }) => {
  if (!g) return null;
  const h = g.harness;
  const c = g.live.clearing;
  const orders = g.live.filled + g.live.waiting;
  const first = c.available
    ? `The worst clearing measured in tests uses ${num(h.worstClearing.gas)} gas and the worst live batch so far (${orders} orders) used ${num(c.gasUsed)} of Reactive's ${num(g.cap)}-gas cap ([reaction](${explorerTx('lasna', c.tx)})).`
    : `The worst clearing measured in tests uses ${num(h.worstClearing.gas)} gas, under Reactive's ${num(g.cap)}-gas cap. The live figure is unavailable: ${c.reason}.`;
  const live = g.live.settles.map((s) =>
    s.available
      ? `- ${s.what} (live, batch ${g.live.batchId}): ${num(s.gasUsed)} gas ([tx](${explorerTx(s.chain, s.tx)}))`
      : `- ${s.what} (live, batch ${g.live.batchId}): unavailable, ${s.reason}`,
  );
  return [
    first,
    '',
    `- Clearing with debts and stale queue entries (tests): ${num(h.deficitVariant.gas)} gas`,
    `- Heaviest LP or inventory job (tests): ${num(h.heaviestOpsJob.gas)} gas`,
    `- Heaviest reaction of a busy loop (tests): ${num(h.heaviestLoopReaction.gas)} gas`,
    `- Resend of four settlements (tests): ${num(h.resendSettlements.gas)} gas`,
    ...live,
  ].join('\n');
};

const scoreboard: Block = ({ results: { latency: l } }) => {
  if (!l) return null;
  const o = l.outcomes;
  return [
    '| orders sent | filled | refunded | reclaimed | stuck | still pending | not placed |',
    '|---|---|---|---|---|---|---|',
    `| ${l.sent} | ${o.filled} | ${o.refunded} | ${o.reclaimed} | ${o.stuck} | ${o.pending} | ${l.notPlaced.reverted + l.notPlaced.sendFailed + l.notPlaced.signFailed} |`,
    '',
    `${l.n} of the ${o.filled} filled orders are complete latency samples; ${l.incomplete} could not be traced end to end and are counted above, never sampled.`,
  ].join('\n');
};

const proofAddresses: Block = ({ deployments: d }) => {
  const rows: string[] = [];
  const add = (net: ChainKey | 'lasna', what: string, addr: unknown) => {
    if (typeof addr === 'string') rows.push(`| ${net === 'lasna' ? 'Lasna' : NETWORK[net]} | ${what} | [\`${addr}\`](${explorerAddress(net, addr)}) |`);
  };
  if (d.lasna) {
    add('lasna', 'GemelClearing', d.lasna.rc);
    add('lasna', 'Engine', d.lasna.engine);
    add('lasna', 'Operations', d.lasna.operations);
    add('lasna', 'LpOps', d.lasna.lpOps);
  }
  for (const net of ['base', 'unichain'] as const) {
    add(net, 'GemelHook', d[net]?.hook);
    add(net, 'gETH', d[net]?.gEth);
  }
  if (!rows.length) return null;
  return ['| network | contract | address |', '|---|---|---|', ...rows].join('\n');
};

/** Every example loop of every path: the order, its Lasna reaction (OrderSeen, from the order's sample), the Lasna
 *  clearing, the settle, and the time between order and settle. */
const proofLoops: Block = ({ results: { latency: l } }) => {
  if (!l) return null;
  const rows: string[] = [];
  for (const p of PATHS as readonly LatencyPath[]) {
    const c = chainOf(p);
    for (const e of l.examples[p]) {
      const seen = l.samples.find((x) => x.chain === c && x.orderId === e.orderId)?.seenLasnaTx;
      rows.push(`| ${LABEL[p]} | #${e.orderId} | ${link(c, e.originTx)} | ${seen ? link('lasna', seen) : '–'} | ${link('lasna', e.lasnaTx)} | ${link(c, e.settleTx)} | ${sec(e.latencyMs)} |`);
    }
  }
  if (!rows.length) return null;
  return [
    '| path | order | origin tx | Lasna reaction (OrderSeen) | Lasna clearing (BatchCleared) | settle tx | origin to settle |',
    '|---|---|---|---|---|---|---|',
    ...rows,
  ].join('\n');
};

export const BLOCKS: Record<string, Block> = {
  tagline,
  'why-omni': whyOmni,
  'latency-client': latencyClient,
  'limits-measured': limitsMeasured,
  'latency-headline': latencyHeadline,
  'latency-table': latencyTable,
  'real-gap': realGap,
  'real-gap-max': realGapMax,
  'replay-table': replayTable,
  'control-slice': pending('controlSlice'),
  'omni-ab': omniAb,
  safety,
  gas,
  scoreboard,
  'proof-addresses': proofAddresses,
  'proof-loops': proofLoops,
  'proof-negatives': proofNegatives,
  'proof-moves': proofMoves,
  'proof-lp': proofLp,
  'arch-moves-footnotes': archMovesFootnotes,
  'arch-lp-footnote': archLpFootnote,
};
