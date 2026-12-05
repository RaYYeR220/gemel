import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlSliceResult, LatencyResult, LpResult, MovesResult, OmniAbResult, RealGapResult, ReplayResult, SafetyResult } from '@gemel/sdk';
import { BLOCKS, NOT_MEASURED, latencyTableOf, maxGapTradeChainOf, type Ctx } from '../src/render/blocks.ts';
import { REPO_ROOT, render } from '../src/render/render.ts';
import { checkRefs, extractProof, proofCheck, type Chain } from '../src/render/check-links.ts';
import { loadResults } from '../src/render/inputs.ts';
import { sec } from '../src/latency/render.ts';

const latency = LatencyResult.parse(JSON.parse(readFileSync(join(REPO_ROOT, 'results/latency.json'), 'utf8')));
const realGap = RealGapResult.parse(JSON.parse(readFileSync(join(REPO_ROOT, 'results/real-gap.json'), 'utf8')));
const omniAb = OmniAbResult.parse(JSON.parse(readFileSync(join(REPO_ROOT, 'results/omni-ab.json'), 'utf8')));

const replay = ReplayResult.parse(JSON.parse(readFileSync(join(REPO_ROOT, 'results/replay.json'), 'utf8')));
const ctx = (over: Partial<Ctx['results']> = {}): Ctx => ({ results: { latency, realGap, omniAb, ...over }, deployments: {} });

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
function workdir(files: Record<string, string>, copyResults: string[] = ['latency', 'real-gap', 'omni-ab']): string {
  const root = mkdtempSync(join(tmpdir(), 'gemel-render-'));
  dirs.push(root);
  mkdirSync(join(root, 'results'));
  mkdirSync(join(root, 'docs'));
  for (const n of copyResults) cpSync(join(REPO_ROOT, `results/${n}.json`), join(root, `results/${n}.json`));
  for (const [f, text] of Object.entries(files)) writeFileSync(join(root, f), text);
  return root;
}
const marked = (...names: string[]) => names.map((n) => `<!-- gemel:${n} -->\nold\n<!-- /gemel:${n} -->`).join('\n\n') + '\n';

describe('render', () => {
  it('render_idempotent: a second run changes nothing', async () => {
    const root = workdir({ 'README.md': marked('tagline', 'latency-headline', 'real-gap', 'omni-ab', 'scoreboard', 'proof-loops') });
    const first = await render({ strict: false, root });
    expect(first.changed).toContain('README.md');
    expect(first.changed).toContain('docs/latency.md');
    const text = readFileSync(join(root, 'README.md'), 'utf8');
    expect(text).not.toContain('old');
    const second = await render({ strict: false, root });
    expect(second.changed).toEqual([]);
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe(text);
  });

  it('render_unknownBlock_fails', async () => {
    const root = workdir({ 'README.md': marked('nonsense') });
    await expect(render({ strict: false, root })).rejects.toThrow(/unknown block "nonsense"/);
  });

  it('render_unclosedBlock_fails', async () => {
    const root = workdir({ 'README.md': '<!-- gemel:tagline -->\nno end\n' });
    await expect(render({ strict: false, root })).rejects.toThrow(/not closed/);
  });

  it('render_strayCloser_fails: a closer with no opener throws', async () => {
    const root = workdir({ 'README.md': '<!-- /gemel:tagline -->\n' });
    await expect(render({ strict: false, root })).rejects.toThrow(/closed but not opened/);
  });

  it('render_crlf: a CRLF file keeps CRLF in every line it rewrites, and a second run changes nothing', async () => {
    const crlf = marked('tagline', 'latency-table').replace(/\n/g, '\r\n');
    const root = workdir({ 'README.md': crlf });
    await render({ strict: false, root });
    const text = readFileSync(join(root, 'README.md'), 'utf8');
    expect(text.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    expect(text).toContain('| path | n | p50 | p95 | p99 | resolution |\r\n|---|');
    expect((await render({ strict: false, root })).changed).toEqual([]);
  });

  it('render_missingResult_rendersNotMeasured, and strict fails without writing', async () => {
    const root = workdir({ 'README.md': marked('control-slice') });
    const out = await render({ strict: false, root });
    expect(out.missing).toEqual(['control-slice']);
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toContain(NOT_MEASURED);
    const root2 = workdir({ 'README.md': marked('control-slice') });
    await expect(render({ strict: true, root: root2 })).rejects.toThrow(/not measured yet: control-slice/);
    expect(readFileSync(join(root2, 'README.md'), 'utf8')).toContain('old');
  });

  it('render_strict_missingResult_fails: no latency.json fails strict even without markers', async () => {
    const root = workdir({ 'README.md': 'plain\n' }, ['real-gap']);
    await expect(render({ strict: true, root })).rejects.toThrow(/docs\/latency\.md/);
  });

  it('render_invalidResult_fails: a file that breaks its schema is never rendered', () => {
    const root = workdir({}, []);
    writeFileSync(join(root, 'results/real-gap.json'), JSON.stringify({ schema: 'gemel.realgap/1' }));
    expect(() => loadResults(root)).toThrow(/results\/real-gap\.json does not match/);
  });
});

describe('blocks', () => {
  it('latencyTable_format: 1243 ms is 1.24 s, columns path, n, p50, p95, p99, resolution', () => {
    expect(sec(1243)).toBe('1.24 s');
    const l = structuredClone(latency);
    l.paths['base-solo'] = { ...l.paths['base-solo'], n: 62, p50Ms: 1243, p95Ms: 2000, p99Ms: null, resolutionMs: 200 };
    const lines = latencyTableOf(l).split('\n');
    expect(lines[0]).toBe('| path | n | p50 | p95 | p99 | resolution |');
    expect(lines[2]).toBe('| Base, batch of Base orders only | 62 | 1.24 s | 2.00 s | – | 200 ms |');
    expect(lines).toHaveLength(6);
  });

  it('proofLoops_explorerLinks: basescan, uniscan and reactscan formats', () => {
    const out = BLOCKS['proof-loops'](ctx())!;
    expect(out).toMatch(/https:\/\/sepolia\.basescan\.org\/tx\/0x[0-9a-f]{64}/);
    expect(out).toMatch(/https:\/\/sepolia\.uniscan\.xyz\/tx\/0x[0-9a-f]{64}/);
    expect(out).toMatch(/https:\/\/lasna\.reactscan\.net\/tx\/0x[0-9a-f]{64}/);
    const unichainRow = out.split('\n').find((r) => r.startsWith('| Unichain, batch of Unichain'))!;
    expect(unichainRow).not.toContain('basescan');
    expect(unichainRow).toMatch(/\d\.\d\d s \|$/);
  });

  it('proofLoops_everyExample: one row per example, each with its OrderSeen reaction from the sample', () => {
    const rows = BLOCKS['proof-loops'](ctx())!.split('\n').slice(2);
    const examples = Object.values(latency.examples).flat();
    expect(rows).toHaveLength(examples.length);
    const e = latency.examples['base-solo'][0];
    const s = latency.samples.find((x) => x.chain === 'base' && x.orderId === e.orderId)!;
    const row = rows.find((r) => r.includes(`| #${e.orderId} |`) && r.startsWith('| Base, batch of Base'))!;
    expect(row).toContain(`https://lasna.reactscan.net/tx/${s.seenLasnaTx}`);
    expect(row).toContain(`https://lasna.reactscan.net/tx/${e.lasnaTx}`);
    expect(row.indexOf(s.seenLasnaTx)).toBeLessThan(row.indexOf(e.lasnaTx));
  });

  it('realGapMax: the widest second, dearer chain first, prices and gap from the file, the swap linked on its chain', () => {
    const m = realGap.maxGap;
    const out = BLOCKS['real-gap-max']({ ...ctx(), maxGapTradeChain: 'base' })!;
    const usd = (e8: number) => `$${(e8 / 1e8).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const [hi, lo] = m.uniPriceE8 >= m.basePriceE8 ? [usd(m.uniPriceE8), usd(m.basePriceE8)] : [usd(m.basePriceE8), usd(m.uniPriceE8)];
    expect(out).toContain(`ETH traded at ${hi} on`);
    expect(out).toContain(`paid ${lo}: a ${m.gapBps.toFixed(2)} bps gap between two pools of the same pair`);
    expect(out).toContain(new Date(m.ts * 1000).toISOString().slice(11, 19) + ' UTC');
    expect(out).toContain(`(https://basescan.org/tx/${m.tradeTx})`);
    expect(BLOCKS['real-gap-max'](ctx())).not.toContain('basescan');
    const flipped = structuredClone(realGap);
    [flipped.maxGap.basePriceE8, flipped.maxGap.uniPriceE8] = [Math.max(m.basePriceE8, m.uniPriceE8), Math.min(m.basePriceE8, m.uniPriceE8)];
    expect(BLOCKS['real-gap-max'](ctx({ realGap: flipped }))).toMatch(/on Base while Unichain paid/);
    expect(BLOCKS['real-gap-max'](ctx({ realGap: undefined }))).toBeNull();
  });

  it('maxGapTradeChainOf: reads the chain of the swap from the tape the result names', () => {
    expect(maxGapTradeChainOf(REPO_ROOT, realGap)).toBe('base');
    expect(maxGapTradeChainOf(REPO_ROOT, undefined)).toBeUndefined();
    expect(maxGapTradeChainOf(REPO_ROOT, { ...realGap, inputs: { tape: 'data/no-such-tape.json' } })).toBeUndefined();
  });

  it('proofAddresses_linksAddresses', () => {
    const out = BLOCKS['proof-addresses']({
      results: {},
      deployments: { lasna: { rc: '0xe0009D871A554a3B170250BD05209E4dA2aB1089' }, base: { hook: '0xf99E6D4348E0029550Ad48De4A625A33cAf06888' } },
    })!;
    expect(out).toContain('https://lasna.reactscan.net/address/0xe0009D871A554a3B170250BD05209E4dA2aB1089');
    expect(out).toContain('https://sepolia.basescan.org/address/0xf99E6D4348E0029550Ad48De4A625A33cAf06888');
  });

  it('tagline_usesMeasuredNumbers: per-chain medians over every complete sample, n is the sample count, no other digits', () => {
    const l = structuredClone(latency);
    // Fixture: three Base samples (solo and netted), one Unichain sample.
    const mk = (chain: 'base' | 'unichain', path: 'base-solo' | 'base-netted' | 'unichain-solo', latencyMs: number) => ({ ...l.samples[0], chain, path, latencyMs });
    l.samples = [mk('base', 'base-solo', 1800), mk('base', 'base-netted', 9000), mk('base', 'base-solo', 2000), mk('unichain', 'unichain-solo', 3200)];
    const out = BLOCKS.tagline(ctx({ latency: l }))!;
    expect(out).toContain('median 2 s on Base');
    expect(out).toContain(', 3.2 s on Unichain');
    expect(out).toContain('over 4 testnet orders');
    expect(out).toContain('One Uniswap v4 pool on Base and Unichain, cleared by one reactive contract.');
    expect(out.replace('v4', '').replace(/\b2\b|3\.2|\b4\b/g, '')).not.toMatch(/\d/);
    expect(BLOCKS.tagline(ctx({ latency: undefined }))).toBeNull();
  });

  it('whyOmni: block time, blocks to clear, legacy block time and the model ratio, all from the files', () => {
    const out = BLOCKS['why-omni']({ ...ctx(), results: { latency, omniAb } })!;
    const now = latency.lasna.blockSec!.medianSec;
    const legacy = latency.context.legacyBlockSec;
    expect(out).toContain(`On ~${now} s blocks an order clears one Lasna block after Reactive sees it.`);
    expect(out).toContain(`On the ~${legacy} s blocks Reactive ran before Omni`);
    expect(out).toContain(`(https://dorahacks.io/hackathon/reactive-omni-buildathon/detail)`);
    expect(out).toContain(`every fill would wait ≥ ${legacy - now} s longer`);
    expect(out).toContain(`LPs lose ${omniAb.model.headline.ratio.toFixed(2)}× as much to arbitrage`);
    expect(BLOCKS['why-omni']({ ...ctx(), results: { latency } })).toBeNull();
  });

  it('latencyClient: client wall clock per chain from the file', () => {
    const out = BLOCKS['latency-client'](ctx())!;
    const c = latency.client.byChain!;
    expect(out).toContain(`Base p50 ${sec(c.base.p50Ms)}, p95 ${sec(c.base.p95Ms)} (n ${c.base.n})`);
    expect(out).toContain(`Unichain p50 ${sec(c.unichain.p50Ms)}, p95 ${sec(c.unichain.p95Ms)} (n ${c.unichain.n})`);
    expect(out).toContain(`polling every ${latency.client.pollMs} ms`);
    expect(BLOCKS['latency-client'](ctx({ latency: undefined }))).toBeNull();
  });

  it('tagline on the real result: n equals the samples behind the medians', () => {
    const out = BLOCKS.tagline(ctx())!;
    const n = Number(/over (\d+) testnet orders/.exec(out)![1]);
    expect(n).toBe(latency.samples.filter((s) => s.chain === 'base').length + latency.samples.filter((s) => s.chain === 'unichain').length);
    expect(n).toBe(latency.n);
    for (const chain of ['base', 'unichain'] as const) {
      const ms = latency.samples.filter((s) => s.chain === chain).map((s) => s.latencyMs).sort((a, b) => a - b);
      const median = ms[Math.ceil(ms.length / 2) - 1];
      expect(out).toContain(`${Number((median / 1000).toFixed(2))} s on ${chain === 'base' ? 'Base' : 'Unichain'}`);
    }
  });

  it('latencyHeadline: p95 carries the single-batch note when the JSON flags a tail', () => {
    const out = BLOCKS['latency-headline'](ctx())!;
    const netted = out.split('\n').find((r) => r.includes('batch netted with Unichain'))!;
    expect(netted).toContain('a single batch of');
    expect(netted).toContain('without it');
    const solo = out.split('\n').find((r) => r.includes('Base, batch of Base orders only'))!;
    expect(solo).not.toContain('single batch');
    expect(out).toContain('1 Lasna block from seen to cleared.');
  });

  it('realGap and omniAb quote the reviewed sentences with file numbers', () => {
    const hours = (realGap.window.toSec - realGap.window.fromSec) / 3600;
    expect(BLOCKS['real-gap'](ctx())).toContain(`averaged ${realGap.twGapBps.toFixed(2)} bps apart over ${hours} hours`);
    const h = omniAb.model.headline;
    expect(BLOCKS['omni-ab'](ctx())).toBe(
      `Batching every ${h.toDtSec} s instead of every ${h.fromDtSec} s raises LP loss to arbitrage ${h.ratio.toFixed(2)}× ($${h.fromUsdPerDayPer1M.toFixed(2)} → $${h.toUsdPerDayPer1M.toFixed(2)} per $1M per day; simulated on real 1-second ETH prices; the closed-form model (Milionis et al. 2023) says ${omniAb.model.ratio7to1.analytic.toFixed(2)}×).`,
    );
  });

  it('replayTable: reviewed sentences from the file, never the thin-depth level', () => {
    const out = BLOCKS['replay-table'](ctx({ replay }))!;
    const f = (v: number) => v.toFixed(2);
    const g = replay.costVsOwnMidBps.gemel.mean;
    const c = replay.costVsOwnMidBps.control.mean;
    const med = replay.scenarios.find((s) => s.depth === 'median' && s.feePips === replay.control.feePips && s.control.split === 'depth')!;
    const mod = replay.scenarios.find((s) => s.depth === replay.depth.label && s.feePips !== replay.control.feePips && s.control.split === 'depth')!;
    expect(out).toContain(`Gemel cost traders ${f(g)} bps vs ${f(c)} bps for two pools split 85/15 like the real ones, ${f(c - g)} bps cheaper (${replay.depth.label} depth; ${f(med.costVsOwnMidBps.control.mean - med.costVsOwnMidBps.gemel.mean)} at median depth), from netting ${(replay.cow.matchedVolumeShare * 100).toFixed(1)}% of volume inside batches.`);
    expect(out).toContain(`Same ${(replay.control.feePips / 10000).toFixed(2)}% fee`);
    expect(out).toContain(`~${f(g - mod.costVsOwnMidBps.control.mean)} bps cheaper than Gemel at ${(replay.control.feePips / 10000).toFixed(2)}%`);
    expect(out).toContain(`Gemel at ${(mod.feePips / 10000).toFixed(2)}% (modeled, not replayed) is ${f(mod.costVsOwnMidBps.gemel.mean)} vs ${f(mod.costVsOwnMidBps.control.mean)} bps.`);
    expect(out).toContain(`Gemel LPs earned slightly less than the control's: ${replay.lp.gemelPnlVsHoldBps.toFixed(3)} vs ${replay.lp.controlPnlVsHoldBps.toFixed(3)} bps vs hold over the 3 hours.`);
    const tenth = replay.scenarios.find((s) => s.depth === 'median-tenth')!;
    expect(out).not.toContain(f(tenth.costVsOwnMidBps.gemel.mean));
    expect(out).not.toContain('median-tenth');
    expect(BLOCKS['replay-table'](ctx())).toBeNull();
  });

  it('replayTable: does not call a loss a win; "slightly" only for a gap under 10%', () => {
    const r = structuredClone(replay);
    r.costVsOwnMidBps.gemel.mean = r.costVsOwnMidBps.control.mean + 1;
    r.lp.gemelPnlVsHoldBps = r.lp.controlPnlVsHoldBps + 0.1;
    const lost = BLOCKS['replay-table'](ctx({ replay: r }))!;
    expect(lost).toContain('1.00 bps dearer');
    expect(lost).toContain('at least as much as');
    r.lp.gemelPnlVsHoldBps = r.lp.controlPnlVsHoldBps * 0.5;
    const less = BLOCKS['replay-table'](ctx({ replay: r }))!;
    expect(less).toContain('earned less than the control');
    expect(less).not.toContain('slightly');
  });

  it('scoreboard counts every outcome', () => {
    const out = BLOCKS.scoreboard(ctx())!;
    expect(out).toContain(`| ${latency.sent} | ${latency.outcomes.filled} |`);
  });
});

describe('proof:check', () => {
  const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
  const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
  const md = [
    `| order | [origin](https://sepolia.basescan.org/tx/${H(1)}) | [settle](https://sepolia.uniscan.xyz/tx/${H(2)}) |`,
    `| negative: reverts | [tx](https://lasna.reactscan.net/tx/${H(3)}) <!-- status 0 --> | [ok](https://lasna.reactscan.net/tx/${H(5)}) |`,
    `| hook | [addr](https://sepolia.basescan.org/address/${A(4)}) |`,
  ].join('\n');

  it('extractProof reads chain, expected status and addresses from the links', () => {
    const { txs, addrs, problems } = extractProof(md);
    expect(problems).toEqual([]);
    expect(txs.map((t) => [t.net, t.expect])).toEqual([['base', 1], ['unichain', 1], ['lasna', 0], ['lasna', 1]]);
    expect(addrs).toEqual([{ net: 'base', addr: A(4), where: 'PROOF.md:3' }]);
  });

  it('extractProof flags a hash without an explorer link', () => {
    expect(extractProof(`| bare ${H(9)} |`).problems[0]).toMatch(/no explorer link/);
  });

  it('extractProof lets a marked pool id stand without a link, and still reads linked txs on that line', () => {
    const r = extractProof(`| \`${H(9)}\` <!-- pool id --> | [x](https://sepolia.basescan.org/tx/${H(8)}) |`);
    expect(r.problems).toEqual([]);
    expect(r.txs.map((x) => x.hash)).toEqual([H(8)]);
  });

  const chain = (status: Record<string, 'success' | 'reverted' | null>, code: Record<string, boolean>): Chain => ({
    receiptStatus: async (_n, h) => {
      if (!(h in status)) throw new Error('rpc down');
      return status[h];
    },
    hasCode: async (_n, a) => code[a] ?? false,
  });

  it('checkRefs passes when statuses and code match, negatives expect revert', async () => {
    const { txs, addrs } = extractProof(md);
    const ok = chain({ [H(1)]: 'success', [H(2)]: 'success', [H(3)]: 'reverted', [H(5)]: 'success' }, { [A(4)]: true });
    expect((await checkRefs(txs, addrs, ok, { attempts: 1 })).failures).toEqual([]);
  });

  it('checkRefs is loud: wrong status, missing receipt, rpc error, empty code', async () => {
    const { txs, addrs } = extractProof(md);
    const bad = chain({ [H(1)]: 'reverted', [H(3)]: 'success' }, {});
    const { failures } = await checkRefs(txs, addrs, bad, { attempts: 2, delayMs: 1 });
    expect(failures).toHaveLength(5);
    expect(failures.join('\n')).toMatch(/status reverted, expected success/);
    expect(failures.join('\n')).toMatch(/status success, expected reverted/);
    expect(failures.join('\n')).toMatch(/no receipt for .* \(rpc down\)/);
    expect(failures.join('\n')).toMatch(/no code at/);
  });

  it('checkRefs retries a receipt that lags', async () => {
    let calls = 0;
    const lag: Chain = { receiptStatus: async () => (++calls < 3 ? null : 'success'), hasCode: async () => true };
    const { failures } = await checkRefs([{ net: 'base', hash: H(1) as `0x${string}`, expect: 1, where: 'x' }], [], lag, { attempts: 4, delayMs: 1 });
    expect(failures).toEqual([]);
    expect(calls).toBe(3);
  });
  it('proofCheck fails when PROOF.md exists but links no transaction', async () => {
    const root = workdir({ 'PROOF.md': 'No links here.' }, []);
    const quiet = { receiptStatus: async () => 'success' as const, hasCode: async () => true };
    const errors: string[] = [];
    const orig = console.error;
    console.error = (m: string) => errors.push(m);
    try {
      expect(await proofCheck(root, quiet, { attempts: 1 })).toBe(1);
    } finally {
      console.error = orig;
    }
    expect(errors.join(' ')).toMatch(/no transaction links/);
  });
});

describe('safety, moves and LP blocks', () => {
  const read = (n: string) => JSON.parse(readFileSync(join(REPO_ROOT, `results/${n}.json`), 'utf8'));
  const safetyR = SafetyResult.parse(read('safety'));
  const movesR = MovesResult.parse(read('moves'));
  const full = (over: Partial<Ctx['results']> = {}) => ctx({ safety: safetyR, moves: movesR, ...over });

  it('safety: forge numbers and one tick per control group, all from the file', () => {
    const out = BLOCKS.safety(full())!;
    const f = safetyR.forge;
    expect(out).toContain(`${f.passed} of ${f.tests} tests pass across ${f.suites} suites`);
    expect(out).toContain(`${f.fuzzRuns} fuzz runs`);
    const names = new Set(safetyR.live.map((c) => c.name));
    expect(out.split('\n').filter((r) => r.startsWith('| ✓ |'))).toHaveLength(names.size);
    expect(BLOCKS.safety(ctx())).toBeNull();
  });

  it('safety: a failed or skipped control is not ticked', () => {
    const s = structuredClone(safetyR);
    s.live[0].ok = false;
    expect(BLOCKS.safety(full({ safety: s }))).toContain('| ✗ |');
  });

  it('proofNegatives: status 0 only on reverting txs, refund control shows placement, refund settle and batch', () => {
    const out = BLOCKS['proof-negatives'](full())!;
    const rows = out.split('\n').slice(2);
    expect(rows).toHaveLength(safetyR.live.length);
    safetyR.live.forEach((c, i) => {
      expect(rows[i].includes('<!-- status 0 -->')).toBe(c.expect === 'revert');
      if (c.expect === 'revert') expect(rows[i]).toContain(`\`${c.error}\``);
      if (c.expect === 'refund') {
        expect(rows[i]).toContain(c.refund!.settleTx.slice(0, 10));
        expect(rows[i]).toContain(`batch ${c.refund!.batchId}`);
      }
    });
    expect(out).toMatch(/https:\/\/sepolia\.uniscan\.xyz\/tx\/0x[0-9a-f]{64}/);
  });

  it('proofNegatives: the markers are what proof:check reads', () => {
    const { txs } = extractProof(BLOCKS['proof-negatives'](full())!);
    const reverts = safetyR.live.filter((c) => c.expect === 'revert').length;
    expect(txs.filter((t) => t.expect === 0)).toHaveLength(reverts);
    expect(txs.filter((t) => t.expect === 1)).toHaveLength(safetyR.live.length - reverts + 1);
  });

  it('proofMoves: burn to landing is the headline, trigger to landing is labelled an upper bound', () => {
    const out = BLOCKS['proof-moves'](full())!;
    const rows = out.split('\n').slice(2, 2 + movesR.moves.length);
    expect(out).toContain('burn to landing | trigger to landing (upper bound)');
    movesR.moves.forEach((m, i) => {
      expect(rows[i]).toContain(sec(m.burnToLandMs!));
      expect(rows[i]).toContain(sec(m.triggerToLandMs!));
      expect(rows[i]).toContain(m.outTx!.slice(0, 10));
      expect(rows[i]).toContain(m.lasnaPlanTx.slice(0, 10));
      expect(rows[i]).toContain(m.inTx!.slice(0, 10));
      expect(rows[i].includes('USDC |') && m.feeUsdc !== undefined).toBe(m.kind === 'USDC');
    });
    expect(out).not.toMatch(/burnToLandMs|triggerToLandMs|triggerBatchId/);
    expect(out).toContain('so it is an upper bound. Burn to landing is observed directly across two block clocks (Base 200 ms, Unichain 1 s).');
  });

  it('safety: the scoreboard gap is said plainly when the file says it is resting limit orders', () => {
    const out = BLOCKS.safety(full())!;
    const sb = safetyR.scoreboard;
    const gap = sb.orders - sb.filled - sb.refunded - sb.reclaimed - sb.skipped;
    expect(out).toContain(`Every order since deployment on both hooks: ${sb.orders} placed`);
    expect(out).toContain(`The other ${gap} were resting limit orders at the time of this read; the first clearing after a limit's deadline refunds it.`);
    expect(out).not.toContain(safetyR.scoreboardNote);
  });

  it('limitsMeasured: move times, pool size and Reactive cost per order, from the files', () => {
    const out = BLOCKS['limits-measured'](full())!;
    for (const m of movesR.moves) expect(out).toContain(sec(m.burnToLandMs!));
    expect(out).toContain(`≈${latency.lreact.perOrder!.toFixed(3)} lREACT per order over ${latency.lreact.orders} orders`);
    const r = (movesR.policy.before as { reserves: { quote: string } }).reserves;
    expect(out).toContain(`${(Number(r.quote) / 1e6).toFixed(2)} USDC`);
    expect(out.split('\n').every((x) => x.startsWith('- **'))).toBe(true);
    expect(BLOCKS['limits-measured']({ ...ctx(), results: {} })).toBeNull();
  });

  it('archMovesFootnotes: one footnote per move with its three transactions', () => {
    const out = BLOCKS['arch-moves-footnotes'](full())!;
    expect(out.split('\n')).toHaveLength(movesR.moves.length);
    for (const m of movesR.moves) for (const h of [m.outTx!, m.lasnaPlanTx, m.inTx!]) expect(out).toContain(h);
    expect(BLOCKS['arch-moves-footnotes'](ctx())).toBeNull();
  });

  it('proofLp: not measured until the file exists, then every step from the real result', () => {
    expect(BLOCKS['proof-lp'](ctx())).toBeNull();
    const lp = LpResult.parse(read('lp'));
    const out = BLOCKS['proof-lp'](ctx({ lp }))!;
    expect(out.split('\n')).toHaveLength(2 + 4 + lp.payouts.length);
    for (const h of [lp.deposit.tx, lp.mint.lasnaTx, lp.withdrawal.requestTx, lp.withdrawal.burnLasnaTx, ...lp.payouts.map((p) => p.payTx!)]) expect(out).toContain(h);
    expect(out).toContain(sec(lp.mint.clientMsFromDepositSent));
    expect(out).toContain(sec(lp.payouts[0].payTsMs! - lp.withdrawal.tsMs));
    expect(out).toContain('https://lasna.reactscan.net/tx/' + lp.mint.lasnaTx);
  });

  it('archLpFootnote: the round trip in order, chains from the file, request to last payout', () => {
    expect(BLOCKS['arch-lp-footnote'](ctx())).toBeNull();
    const lp = LpResult.parse(read('lp'));
    const out = BLOCKS['arch-lp-footnote'](ctx({ lp }))!;
    const hashes = [lp.deposit.tx, lp.mint.lasnaTx, lp.withdrawal.requestTx, lp.withdrawal.burnLasnaTx, ...lp.payouts.map((p) => p.payTx!)];
    const at = hashes.map((h) => out.indexOf(h));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const last = Math.max(...lp.payouts.map((p) => p.payTsMs!));
    expect(out).toContain(`${sec(last - lp.withdrawal.tsMs)} from request to payout`);
    expect(out.split('\n')).toHaveLength(1);
    const unpaid = { ...lp, payouts: lp.payouts.map((p) => ({ ...p, payTx: undefined })) };
    expect(BLOCKS['arch-lp-footnote'](ctx({ lp: unpaid }))).toBeNull();
  });
});

describe('control-slice block', () => {
  const slice = ControlSliceResult.parse(JSON.parse(readFileSync(join(REPO_ROOT, 'results/control-slice.json'), 'utf8')));
  const a = slice.analysis as { controlVirtualQuotePerPoolRaw: string; tradeShareOfControlPoolPct: number; lpLoss: { perPairQuoteRaw: number; bpsOfCombinedQuoteReserves: number } };
  const run = slice.inputs.pairsRun as number;

  it('controlSlice_numbersFromTheFile: every figure of the reviewed framing is derived from the JSON', () => {
    expect(BLOCKS['control-slice'](ctx())).toBeNull();
    const out = BLOCKS['control-slice'](ctx({ controlSlice: slice }))!;
    const para = out.split('\n')[0];
    expect(para).toContain(`${slice.summary.keptPairs} pairs of equal-size opposite cross-chain orders (one trader, ${Number(slice.pairs[0].sizes.buyQuoteIn) / 1e6} USDC each way)`);
    expect(para).toContain(`about ${Math.round(Number(a.controlVirtualQuotePerPoolRaw) / 1e6)} USDC each, so each trade moved its pool about ${Math.round(a.tradeShareOfControlPoolPct)}%`);
    expect(para).toContain(`cost about ${Math.round(slice.summary.controlCostBpsMean!)} bps`);
    expect(para).toContain(`a gap of about ${(Math.round(slice.summary.controlGapBpsMean! / 10) * 10).toLocaleString('en-US')} bps`);
    expect(para).toContain(`(${slice.summary.discardedPairs} of ${run} attempted pairs did not clear together and are excluded)`);
    expect(para).toContain("Gemel's best case");
    expect(para).toMatch(/about 2% of volume nets, and Gemel's edge over equally split pools at the same fee is under 1 bps\./);
    expect(slice.summary.gemelCostBpsMean).toBe(0);
    expect(para).toContain('at the mid with no price impact and no fee');
  });

  it('controlSlice_honestCaveats: missed target, LP-loss scope, dropped pair, both pools and PoolManagers linked', () => {
    const out = BLOCKS['control-slice'](ctx({ controlSlice: slice }))!;
    expect(slice.keptMet).toBe(false);
    expect(out).toContain(`aimed for ${slice.targetKept} kept pairs and kept ${slice.summary.keptPairs}`);
    expect(out).toContain(`${(a.lpLoss.perPairQuoteRaw / 1e6).toFixed(4)} USDC per pair`);
    expect(out).toContain(`${a.lpLoss.bpsOfCombinedQuoteReserves.toFixed(1)} bps`);
    expect(out).toContain('the arbitrage step only');
    expect(out).toContain('not a comparison of LP returns');
    expect(out).toContain('pair 8');
    const pools = slice.inputs.controlPools as Record<string, { poolId: string }>;
    expect(out).toContain(pools.base.poolId);
    expect(out).toContain(pools.unichain.poolId);
    expect(out).toContain('https://sepolia.basescan.org/address/0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408');
    expect(out).toContain('https://sepolia.uniscan.xyz/address/0x00B036B58a818B1BC34d502D3fE730Db729e62AC');
    expect(out).toContain(slice.pairs[0].control.baseTx);
  });

  it('controlSlice_followsTheData: a met target drops the shortfall line; Gemel with a cost is not called free', () => {
    const met = structuredClone(slice);
    met.keptMet = true;
    expect(BLOCKS['control-slice'](ctx({ controlSlice: met }))).not.toContain('aimed for');
    const paid = structuredClone(slice);
    paid.pairs[0].gemel.costBps = [30, 31];
    expect(BLOCKS['control-slice'](ctx({ controlSlice: paid }))).not.toContain('no price impact and no fee');
  });

  it('controlSliceTxs_everyKeptPairLinked: one row per pair, chains right, arbitrage buys on the cheaper (Unichain) pool', () => {
    const out = BLOCKS['control-slice-txs'](ctx({ controlSlice: slice }))!;
    expect(out.split('\n')).toHaveLength(2 + slice.pairs.length);
    for (const p of slice.pairs) {
      const row = out.split('\n').find((r) => r.startsWith(`| ${p.index} |`))!;
      expect(row).toContain(`https://sepolia.basescan.org/tx/${p.control.baseTx}`);
      expect(row).toContain(`https://sepolia.uniscan.xyz/tx/${p.control.uniTx}`);
      expect(row).toContain(`https://sepolia.uniscan.xyz/tx/${p.control.arb!.txs[0]}`);
      expect(row).toContain(`https://sepolia.basescan.org/tx/${p.control.arb!.txs[1]}`);
    }
  });
});
