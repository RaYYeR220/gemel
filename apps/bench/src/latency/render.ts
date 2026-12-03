// docs/latency.md, written entirely from results/latency.json: every number on the page comes from that file.
import { explorerTx, type ChainKey, type Hex, type LatencyPath, type LatencyResult, type LatencyStats } from '@gemel/sdk';
import { PATHS } from './summary.ts';

/** 1243 → "1.24 s"; null → "–". */
export const sec = (ms: number | null): string => (ms === null ? '–' : `${(ms / 1000).toFixed(2)} s`);
const num = (v: number | null): string => (v === null ? '–' : `${v}`);
const short = (h: string) => `${h.slice(0, 10)}…`;
const link = (chain: ChainKey | 'lasna', h: Hex) => `[${short(h)}](${explorerTx(chain, h)})`;
const utc = (sec: number) => new Date(sec * 1000).toISOString().replace('.000Z', 'Z');
const chainOf = (p: LatencyPath): ChainKey => (p.startsWith('base') ? 'base' : 'unichain');
const LABEL: Record<LatencyPath, string> = {
  'base-solo': 'Base, batch of Base orders only',
  'base-netted': 'Base, batch netted with Unichain',
  'unichain-solo': 'Unichain, batch of Unichain orders only',
  'unichain-netted': 'Unichain, batch netted with Base',
};
const PHASE: Record<string, string> = { A: 'solo, one order every few seconds', B: 'cross-chain pair, timed to co-arrive', C: 'burst on both chains', D: 'inventory drain' };

const statRow = (label: string, x: LatencyStats) =>
  `| ${label} | ${x.n} | ${sec(x.p50Ms)} | ${sec(x.p95Ms)} | ${sec(x.p99Ms)} | ${sec(x.minMs)} | ${sec(x.maxMs)} | ${x.resolutionMs} ms | ${num(x.settleBlocks.p50)} / ${num(x.settleBlocks.p95)} | ${num(x.seenToClearBlocks.p50)} / ${num(x.seenToClearBlocks.p95)} |`;

/** How much of the schedule went out, and the floor that stops it, when the result records them. */
function plannedLine(r: LatencyResult): string[] {
  const planned = typeof r.inputs.planned === 'number' ? r.inputs.planned : null;
  const floor = typeof r.inputs.rcFloorLreact === 'string' ? r.inputs.rcFloorLreact : null;
  if (planned === null || planned === r.sent) return [];
  const end = Number(BigInt(r.lreact.endWei) / 10n ** 14n) / 1e4;
  const why = floor ? ` The runner sends no further group once the clearing contract holds under ${floor} lREACT; it held ${end} lREACT at the end.` : '';
  return [`${r.sent} of the ${planned} planned orders were sent.${why}`, ''];
}

export function renderLatencyDoc(r: LatencyResult, opts: { resultPath: string; script: string }): string {
  const L: string[] = [];
  const push = (...xs: string[]) => L.push(...xs);
  push(
    '# Full-loop latency',
    '',
    `Rendered from \`${opts.resultPath}\` (generated ${r.generatedAt}, code ${r.gitSha.slice(0, 7)}) by \`${opts.script}\`. Do not edit by hand.`,
    '',
    `**${r.n} complete fills** out of ${r.sent} orders sent on the \`${r.instance}\` deployment (batch every ${r.batchBlocks} Lasna block), between ${utc(r.window.fromSec)} and ${utc(r.window.toSec)}.`,
    '',
    ...plannedLine(r),
    '## Method',
    '',
    r.method,
    '',
    '## Fill latency by path',
    '',
    'Origin block to settle block on the order’s own chain. Settle blocks are counted on that chain; the Reactive leg is counted in Lasna blocks, `OrderSeen` to the `BatchCleared` that paid the order.',
    '',
    '| path | n | p50 | p95 | p99 | min | max | resolution | settle blocks p50 / p95 | Lasna blocks seen→cleared p50 / p95 |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...PATHS.map((p) => statRow(LABEL[p], r.paths[p])),
    '',
    '## By how the orders were sent',
    '',
    '| sent as | chain | n | p50 | p95 | max |',
    '|---|---|---|---|---|---|',
    ...r.byPhase.map((x) => `| ${PHASE[x.phase]} | ${x.chain} | ${x.n} | ${sec(x.p50Ms)} | ${sec(x.p95Ms)} | ${sec(x.maxMs)} |`),
    '',
    `Cross-chain pairs: ${r.pairs.sent} sent, ${r.pairs.bothFilled} with both orders filled, ${r.pairs.sameLasnaBlock} seen by the clearing contract in the same Lasna block, ${r.pairs.sameBatch} cleared in one batch at one price.`,
    '',
  );
  if (r.bursts.length) {
    push('| burst | sent | filled | batches | of them netted across chains |', '|---|---|---|---|---|');
    for (const b of r.bursts) push(`| ${b.group} | ${b.sent} | ${b.filled} | ${b.batches} | ${b.crossChainBatches} |`);
    push('');
  }
  push(
    '## Outcomes',
    '',
    `Filled ${r.outcomes.filled}, refunded ${r.outcomes.refunded}, reclaimed ${r.outcomes.reclaimed}, stuck ${r.outcomes.stuck}, still pending ${r.outcomes.pending}; incompletely traced ${r.incomplete}. Not placed: ${r.notPlaced.reverted} reverted, ${r.notPlaced.sendFailed} refused by the RPC, ${r.notPlaced.signFailed} not signed. None of these is a latency sample.`,
    '',
  );
  if (r.others.length) {
    push('| order | chain | outcome | origin tx | settle tx | note |', '|---|---|---|---|---|---|');
    for (const o of r.others) {
      const note = [o.incomplete ? 'trace incomplete' : '', o.refundLatencyMs !== null ? `refunded after ${sec(o.refundLatencyMs)}` : '', o.error ?? '']
        .filter(Boolean)
        .join('; ');
      push(`| ${o.key} | ${o.chain} | ${o.outcome} | ${o.originTx ? link(o.chain, o.originTx) : '–'} | ${o.settleTx ? link(o.chain, o.settleTx) : '–'} | ${note || '–'} |`);
    }
    push('');
  }
  push(
    '## Client wall clock',
    '',
    `From handing the signed swap to the RPC to seeing the fill by polling the hook every ${r.client.pollMs} ms: p50 ${sec(r.client.p50Ms)}, p95 ${sec(r.client.p95Ms)} (${r.client.n} fills).${
      r.client.byChain
        ? ` Base ${sec(r.client.byChain.base.p50Ms)} / ${sec(r.client.byChain.base.p95Ms)}, Unichain ${sec(r.client.byChain.unichain.p50Ms)} / ${sec(r.client.byChain.unichain.p95Ms)} (p50 / p95): each chain's public read endpoint adds its own delay.`
        : ''
    } A fill whose watch saw a stale endpoint until it gave up was traced again afterwards and has no client time.`,
    '',
    '## Inventory moves in the window',
    '',
    `gETH teleports landed: ${r.moves.gETH.n} (p50 ${sec(r.moves.gETH.p50Ms)}); USDC moves over CCTP landed: ${r.moves.USDC.n} (p50 ${sec(r.moves.USDC.p50Ms)}). Burn block to landing block.`,
    '',
    '## Reactive cost',
    '',
    `The clearing contract spent ${r.lreact.perOrder === null ? '–' : r.lreact.perOrder.toFixed(4)} lREACT per order over ${r.lreact.orders} orders (balance before the run and once idle after it).`,
    '',
    '## Example loops',
    '',
    '| path | order | origin tx | Lasna clearing tx | settle tx | latency |',
    '|---|---|---|---|---|---|',
  );
  for (const p of PATHS) {
    for (const e of r.examples[p]) {
      push(`| ${p} | ${e.orderId} | ${link(chainOf(p), e.originTx)} | ${link('lasna', e.lasnaTx)} | ${link(chainOf(p), e.settleTx)} | ${sec(e.latencyMs)} |`);
    }
  }
  push(
    '',
    '## Reading these numbers',
    '',
    r.context.text,
    '',
    `- Polling keeper: ${sec(r.context.keeper.ms)} (${r.context.keeper.source}).`,
    `- Legacy Reactive block interval: about ${r.context.legacyBlockSec} s.`,
    '',
    `Every sample, with its four transactions and block numbers, is in \`${opts.resultPath}\` under \`samples\`.`,
    '',
  );
  return L.join('\n');
}
