// Blocks drawn from the safety, moves and LP results. Every cell comes from the file; the labels are the file's own.
import { explorerTx, type ChainKey, type Hex, type MoveRecord, type SafetyControl } from '@gemel/sdk';
import { sec } from '../latency/render.ts';
import type { Block } from './blocks.ts';

type Net = ChainKey | 'lasna';
const NAME: Record<Net, string> = { base: 'Base', unichain: 'Unichain', lasna: 'Lasna' };
const short = (h: string) => `${h.slice(0, 10)}…`;
const txLink = (net: Net, h: Hex | undefined): string => (h ? `[${short(h)}](${explorerTx(net, h)})` : '–');
const REVERTED = ' <!-- status 0 -->';

/** Raw units to a decimal string: wei at 18 places, USDC at 6, trimmed to 6 decimals. */
const units = (raw: string, places: number): string => {
  const v = BigInt(raw);
  const base = 10n ** BigInt(places);
  const frac = (v % base).toString().padStart(places, '0').slice(0, 6).replace(/0+$/, '');
  return `${v / base}${frac ? `.${frac}` : ''}`;
};
const amountOf = (m: MoveRecord): string => (m.kind === 'gETH' ? `${units(m.amount, 18)} gETH` : `${units(m.amount, 6)} USDC`);

const MARK = (ok: boolean, skipped?: boolean): string => (skipped ? 'skipped' : ok ? '✓' : '✗');
const labelOf = (c: SafetyControl): string => c.label ?? c.name;

export const safety: Block = ({ results: { safety: s } }) => {
  if (!s) return null;
  const f = s.forge;
  const sb = s.scoreboard;
  const groups = new Map<string, SafetyControl[]>();
  for (const c of s.live) groups.set(c.name, [...(groups.get(c.name) ?? []), c]);
  const rows = [...groups.values()].map((cs) => {
    const ok = cs.every((c) => c.ok && !c.skipped);
    const chains = cs.map((c) => NAME[c.chain]).join(' and ');
    return `| ${MARK(ok)} | ${labelOf(cs[0])} | ${chains} |`;
  });
  return [
    `Foundry: ${f.passed} of ${f.tests} tests pass across ${f.suites} suites (${f.failed} failed); ${f.fuzzRuns} fuzz runs per test, invariants ${f.invariantRuns} runs of depth ${f.invariantDepth}.`,
    '',
    `Live controls on the deployed pools, ${s.live.length} transactions:`,
    '',
    '| result | control | chains |',
    '|---|---|---|',
    ...rows,
    '',
    `Every order since deployment on both hooks: ${sb.orders} placed, ${sb.filled} filled, ${sb.refunded} refunded, ${sb.reclaimed} reclaimed, ${sb.skipped} skipped; ${sb.stuckOrders} stuck orders, ${sb.stuckCallbacks} stuck callbacks, ${sb.clearFailed} failed clearings, over ${sb.batches} batches.${scoreboardGap(s)}`,
  ].join('\n');
};

/** The orders the scoreboard counts as neither filled, refunded, reclaimed nor skipped, said plainly. */
function scoreboardGap(s: NonNullable<Parameters<Block>[0]['results']['safety']>): string {
  const sb = s.scoreboard;
  const gap = sb.orders - sb.filled - sb.refunded - sb.reclaimed - sb.skipped;
  if (gap <= 0) return '';
  if (/resting limit/.test(s.scoreboardNote)) {
    return ` The other ${gap} ${gap === 1 ? 'was a resting limit order' : 'were resting limit orders'} at the time of this read; the first clearing after a limit's deadline refunds it.`;
  }
  return ` ${s.scoreboardNote}`;
}

/** One row per live control: label, chain, transaction, and what was observed. Reverts carry the status marker proof:check reads. */
export const proofNegatives: Block = ({ results: { safety: s } }) => {
  if (!s) return null;
  const rows = s.live.map((c) => {
    const chain = NAME[c.chain];
    const label = labelOf(c);
    if (c.expect === 'revert') {
      const tx = c.txHash ? `${txLink(c.chain, c.txHash)}${REVERTED}` : '–';
      const seen = c.skipped ? `skipped: ${c.observed}` : c.error ? `\`${c.error}\`${c.ok ? '' : ` (not seen: ${c.observed})`}` : c.observed;
      return `| ${label} | ${chain} | ${tx} | ${seen} |`;
    }
    const r = c.refund;
    const refund = r
      ? `order placed in the transaction shown, refunded in ${txLink(c.chain, r.settleTx)}${r.batchId ? ` (batch ${r.batchId})` : ''}`
      : c.observed;
    return `| ${label} | ${chain} | ${c.txHash ? txLink(c.chain, c.txHash) : '–'} | ${c.ok ? 'refunded in full: ' : 'not refunded: '}${refund} |`;
  });
  return ['| control | chain | transaction | observed |', '|---|---|---|---|', ...rows].join('\n');
};

/** 200 becomes "200 ms", 1000 becomes "1 s". */
const resolution = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${ms / 1000} s`);

/** How the two times are measured, with each chain's block-clock resolution as the moves recorded it. */
function movesNote(m: NonNullable<Parameters<Block>[0]['results']['moves']>): string {
  const res = new Map<Net, number>();
  for (const x of m.moves) {
    const r = x.resolutionMs;
    if (r) {
      res.set(x.from, r.out);
      res.set(x.to, r.in);
    }
  }
  const clocks = (['base', 'unichain'] as const).filter((c) => res.has(c)).map((c) => `${NAME[c]} ${resolution(res.get(c)!)}`);
  return (
    'Trigger to landing counts from the last batch that paid the receiving chain before the move was planned, so it is an upper bound. ' +
    `Burn to landing is observed directly across two block clocks${clocks.length ? ` (${clocks.join(', ')})` : ''}.`
  );
}

const route = (m: MoveRecord): string => `${NAME[m.from]} → ${NAME[m.to]}`;
const kindOf = (m: MoveRecord): string => (m.kind === 'gETH' ? 'gETH teleport' : 'USDC over CCTP v2');

/** burnToLandMs is the headline; triggerToLandMs counts from the triggering settlement and is only an upper bound. */
export const proofMoves: Block = ({ results: { moves: m } }) => {
  if (!m) return null;
  if (!m.moves.length) return m.notes.join(' ') || null;
  const rows = m.moves.map((x) => {
    const ms = (v: number | undefined) => (v === undefined ? '–' : sec(v));
    const fee = x.feeUsdc ? `${units(x.feeUsdc, 6)} USDC` : '–';
    const status = x.status === 'in' ? '' : ` (${x.status})`;
    return `| ${kindOf(x)}${status} | ${route(x)} | ${amountOf(x)} | ${txLink(x.from, x.outTx)} | ${txLink('lasna', x.lasnaPlanTx)} | ${txLink(x.to, x.inTx)} | ${ms(x.burnToLandMs)} | ${ms(x.triggerToLandMs)} | ${fee} |`;
  });
  return [
    '| move | direction | amount | burn tx | Lasna plan tx | landing tx | burn to landing | trigger to landing (upper bound) | CCTP fee |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows,
    '',
    movesNote(m),
  ].join('\n');
};

/** Footnotes under the architecture paths: the live moves of the current deployment, with their transactions. */
export const archMovesFootnotes: Block = ({ results: { moves: m } }) => {
  if (!m || !m.moves.length) return null;
  const lines = m.moves.map((x, i) => {
    const out = x.kind === 'gETH' ? '`teleportOut`' : 'CCTP burn';
    const inn = x.kind === 'gETH' ? '`teleportIn`' : 'forwarded mint';
    return `${i + 1}. ${kindOf(x)}, ${route(x)}, ${amountOf(x)}: planned on Lasna ${txLink('lasna', x.lasnaPlanTx)}, ${out} on ${NAME[x.from]} ${txLink(x.from, x.outTx)}, ${inn} on ${NAME[x.to]} ${txLink(x.to, x.inTx)}; ${x.burnToLandMs === undefined ? 'landing time not recorded' : `${sec(x.burnToLandMs)} from burn to landing`}.`;
  });
  return lines.join('\n');
};

/** One LP round trip: deposit, shares minted at maturity, withdraw request, valuation, payout(s). */
export const proofLp: Block = ({ results: { lp } }) => {
  if (!lp) return null;
  const d = lp.deposit;
  const w = lp.withdrawal;
  const rows = [
    `| deposit | ${NAME[d.chain]} | ${txLink(d.chain, d.tx)} | ${units(d.quoteAmount, 6)} USDC and ${units(d.baseAmount, 18)} gETH |`,
    `| shares minted | Lasna | ${txLink('lasna', lp.mint.lasnaTx)} | ${sec(lp.mint.clientMsFromDepositSent)} after the deposit was handed to the RPC (local clock, polled every ${lp.mint.pollMs} ms) |`,
    `| withdraw request | ${NAME[w.chain]} | ${txLink(w.chain, w.requestTx)} | all shares |`,
    `| valued, shares burned | Lasna | ${txLink('lasna', w.burnLasnaTx)} | Lasna block ${w.burnLasnaBlock} |`,
    ...lp.payouts.map(
      (p) => `| payout (${p.status}) | ${NAME[p.chain]} | ${p.payTx ? txLink(p.chain, p.payTx) : '–'} | ${p.payTsMs === undefined ? '–' : `${sec(p.payTsMs - w.tsMs)} after the request`}; ${units(p.quoteAmount, 6)} USDC and ${units(p.baseAmount, 18)} gETH |`,
    ),
  ];
  return ['| step | chain | transaction | detail |', '|---|---|---|---|', ...rows].join('\n');
};

/** The architecture footnote for the LP path: the round trip's transactions in order, and request to last payout. */
export const archLpFootnote: Block = ({ results: { lp } }) => {
  if (!lp) return null;
  const d = lp.deposit;
  const w = lp.withdrawal;
  const paid = lp.payouts.filter((p) => p.payTx);
  if (!paid.length) return null;
  const payouts = paid.map((p) => `on ${NAME[p.chain]} ${txLink(p.chain, p.payTx)}`).join(' and ');
  const times = paid.map((p) => p.payTsMs).filter((t): t is number => t !== undefined);
  const took = times.length === paid.length ? `; ${sec(Math.max(...times) - w.tsMs)} from request to payout` : '';
  return (
    `LP round trip, deposit on ${NAME[d.chain]} and withdrawal on ${NAME[w.chain]}: deposit ${txLink(d.chain, d.tx)}, ` +
    `shares minted on Lasna ${txLink('lasna', lp.mint.lasnaTx)}, withdraw request ${txLink(w.chain, w.requestTx)}, ` +
    `valued on Lasna ${txLink('lasna', w.burnLasnaTx)}, paid ${payouts}${took}.`
  );
};
