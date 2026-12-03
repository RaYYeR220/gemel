import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LatencyResult, OmniAbResult, RealGapResult } from '@gemel/sdk';
import { BLOCKS, NOT_MEASURED, latencyTableOf, type Ctx } from '../src/render/blocks.ts';
import { REPO_ROOT, render } from '../src/render/render.ts';
import { checkRefs, extractProof, type Chain } from '../src/render/check-links.ts';
import { loadResults, type ReplayView } from '../src/render/inputs.ts';
import { sec } from '../src/latency/render.ts';

const latency = LatencyResult.parse(JSON.parse(readFileSync(join(REPO_ROOT, 'results/latency.json'), 'utf8')));
const realGap = RealGapResult.parse(JSON.parse(readFileSync(join(REPO_ROOT, 'results/real-gap.json'), 'utf8')));
const omniAb = OmniAbResult.parse(JSON.parse(readFileSync(join(REPO_ROOT, 'results/omni-ab.json'), 'utf8')));

const cost = (mean: number) => ({ mean });
const replay: ReplayView = {
  schema: 'gemel.replay/1',
  generatedAt: '2026-12-03T00:00:00.000Z',
  gitSha: 'a'.repeat(40),
  window: { fromSec: 0, toSec: 10800 },
  depth: { label: 'first-swap' },
  costVsOwnMidBps: { gemel: cost(29.63), control: cost(30.31) },
  lp: { gemelPnlVsHoldBps: 0.116, controlPnlVsHoldBps: 0.119 },
  cow: { matchedVolumeShare: 0.0212 },
  scenarios: [
    { depth: 'median', feePips: 3000, control: { split: 'depth' }, costVsOwnMidBps: { gemel: cost(30.41), control: cost(31.22) } },
    { depth: 'first-swap', feePips: 500, control: { split: 'depth' }, costVsOwnMidBps: { gemel: cost(5.12), control: cost(5.27) } },
    { depth: 'median-tenth', feePips: 3000, control: { split: 'depth' }, costVsOwnMidBps: { gemel: cost(39.37), control: cost(41.76) } },
  ],
};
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

  it('render_missingResult_rendersNotMeasured, and strict fails without writing', async () => {
    const root = workdir({ 'README.md': marked('safety') });
    const out = await render({ strict: false, root });
    expect(out.missing).toEqual(['safety']);
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toContain(NOT_MEASURED);
    const root2 = workdir({ 'README.md': marked('safety') });
    await expect(render({ strict: true, root: root2 })).rejects.toThrow(/not measured yet: safety/);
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

  it('proofAddresses_linksAddresses', () => {
    const out = BLOCKS['proof-addresses']({
      results: {},
      deployments: { lasna: { rc: '0xe0009D871A554a3B170250BD05209E4dA2aB1089' }, base: { hook: '0xf99E6D4348E0029550Ad48De4A625A33cAf06888' } },
    })!;
    expect(out).toContain('https://lasna.reactscan.net/address/0xe0009D871A554a3B170250BD05209E4dA2aB1089');
    expect(out).toContain('https://sepolia.basescan.org/address/0xf99E6D4348E0029550Ad48De4A625A33cAf06888');
  });

  it('tagline_usesMeasuredNumbers: fixture p50 and n, no other digits', () => {
    const l = structuredClone(latency);
    l.paths['base-solo'].p50Ms = 1800;
    l.paths['unichain-solo'].p50Ms = 3200;
    (l as { n: number }).n = 77;
    const out = BLOCKS.tagline(ctx({ latency: l }))!;
    expect(out).toContain('1.8 s on Base');
    expect(out).toContain('3.2 s on Unichain');
    expect(out).toContain('over 77 live orders');
    expect(out.replace(/1\.8|3\.2|77/g, '')).not.toMatch(/\d/);
    expect(BLOCKS.tagline(ctx({ latency: undefined }))).toBeNull();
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
    expect(BLOCKS['real-gap'](ctx())).toMatch(/^Today's real Base and Unichain WETH\/USDC pools averaged 0\.83 bps apart over 3 hours/);
    const ab = BLOCKS['omni-ab'](ctx())!;
    expect(ab).toBe(
      'Batching every 7 s instead of every 1 s raises LP loss to arbitrage 1.79× ($8.66 → $15.52 per $1M per day; simulated on real 1-second ETH prices; the √Δt formula says 2.56×).',
    );
  });

  it('replayTable: reviewed sentences, never the thin-depth level', () => {
    const out = BLOCKS['replay-table'](ctx({ replay }))!;
    expect(out).toContain('Gemel cost traders 29.63 bps vs 30.31 bps for two pools split 85/15 like the real ones, 0.68 bps cheaper (first-swap depth; 0.81 at median depth), from netting 2.1% of volume inside batches.');
    expect(out).toContain("today's 0.05% Base and Unichain pools are ~24.36 bps cheaper than Gemel at 0.30%");
    expect(out).toContain('Gemel at 0.05% (modeled, not replayed) is 5.12 vs 5.27 bps.');
    expect(out).toContain("Gemel LPs earned slightly less than the control's: 0.116 vs 0.119 bps vs hold over the 3 hours.");
    expect(out).not.toMatch(/39\.37|41\.76|median-tenth/);
    expect(BLOCKS['replay-table'](ctx())).toBeNull();
  });

  it('replayTable: does not call a loss a win', () => {
    const r = structuredClone(replay);
    r.costVsOwnMidBps = { gemel: cost(31), control: cost(30) };
    r.lp = { gemelPnlVsHoldBps: 0.2, controlPnlVsHoldBps: 0.1 };
    const out = BLOCKS['replay-table'](ctx({ replay: r }))!;
    expect(out).toContain('1.00 bps dearer');
    expect(out).toContain('at least as much as');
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
    `| negative: reverts, status 0 | [tx](https://lasna.reactscan.net/tx/${H(3)}) |`,
    `| hook | [addr](https://sepolia.basescan.org/address/${A(4)}) |`,
  ].join('\n');

  it('extractProof reads chain, expected status and addresses from the links', () => {
    const { txs, addrs, problems } = extractProof(md);
    expect(problems).toEqual([]);
    expect(txs.map((t) => [t.net, t.expect])).toEqual([['base', 1], ['unichain', 1], ['lasna', 0]]);
    expect(addrs).toEqual([{ net: 'base', addr: A(4), where: 'PROOF.md:3' }]);
  });

  it('extractProof flags a hash without an explorer link', () => {
    expect(extractProof(`| bare ${H(9)} |`).problems[0]).toMatch(/no explorer link/);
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
    const ok = chain({ [H(1)]: 'success', [H(2)]: 'success', [H(3)]: 'reverted' }, { [A(4)]: true });
    expect((await checkRefs(txs, addrs, ok, { attempts: 1 })).failures).toEqual([]);
  });

  it('checkRefs is loud: wrong status, missing receipt, rpc error, empty code', async () => {
    const { txs, addrs } = extractProof(md);
    const bad = chain({ [H(1)]: 'reverted', [H(3)]: 'success' }, {});
    const { failures } = await checkRefs(txs, addrs, bad, { attempts: 2, delayMs: 1 });
    expect(failures).toHaveLength(4);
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
});
