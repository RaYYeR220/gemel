import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GasResult } from '@gemel/sdk';
import { harnessOf, parseGas } from '../src/gas.ts';
import { BLOCKS, type Ctx } from '../src/render/blocks.ts';
import { REPO_ROOT } from '../src/render/render.ts';

const gas = GasResult.parse(JSON.parse(readFileSync(join(REPO_ROOT, 'results/gas.json'), 'utf8')));
const ctx = (g: GasResult | undefined): Ctx => ({ results: { gas: g }, deployments: {} });
const n = (v: number) => v.toLocaleString('en-US');

const forge = (logs: Record<string, string[]>) => ({
  'test/Gas.t.sol:GasTest': {
    test_results: Object.fromEntries(Object.entries(logs).map(([t, l]) => [`${t}()`, { status: 'Success', decoded_logs: l }])),
  },
  'test/Other.t.sol:OtherTest': { test_results: { 'test_x()': { status: 'Success', decoded_logs: ['(a) not gas: 1'] } } },
});
const SAMPLE = forge({
  test_a: ['(a) clearing, short: 700000'],
  test_b: ['(b) clearing with debts: 746000'],
  test_c: ['(c) streak: 720000'],
  test_d: ['(d) resend step: 300000'],
  test_e: ['(e) deposit matures: 100000', '(e) heaviest LP or inventory job: 400000'],
  test_f: ['reactions metered: 40', 'heaviest: depositMatures: 410000'],
});

describe('gas harness parse', () => {
  it('reads every logged figure of the Gas suite only, and picks the worst clearing across shapes', () => {
    const p = parseGas(SAMPLE);
    expect(p.tests).toBe(6);
    expect(p.passed).toBe(6);
    expect(p.figures.map((f) => f.gas)).not.toContain(1);
    const h = harnessOf(SAMPLE);
    expect(h.worstClearing).toEqual({ test: 'test_b', label: '(b) clearing with debts', gas: 746000 });
    expect(h.deficitVariant.gas).toBe(746000);
    expect(h.heaviestOpsJob.gas).toBe(400000);
    expect(h.heaviestLoopReaction.gas).toBe(410000);
    expect(h.resendSettlements.gas).toBe(300000);
  });

  it('refuses a run that logged no clearing figure', () => {
    expect(() => harnessOf(forge({ test_a: [] }))).toThrow(/no figure/);
  });
});

describe('gas results file', () => {
  it('stays under the cap in both the tests and the live batch', () => {
    expect(gas.cap).toBe(900_000);
    expect(gas.harness.worstClearing.gas).toBeLessThan(gas.harness.budget);
    expect(gas.harness.budget).toBeLessThan(gas.cap);
    expect(gas.harness.worstClearing.gas).toBe(Math.max(...gas.harness.figures.filter((f) => /^\((a|a'|b|c)\) /.test(f.label)).map((f) => f.gas)));
    if (gas.live.clearing.available) expect(gas.live.clearing.gasUsed).toBeLessThan(gas.cap);
  });

  it('rejects an unknown field', () => {
    expect(GasResult.safeParse({ ...gas, extra: 1 }).success).toBe(false);
  });
});

describe('gas block', () => {
  it('derives every number from the file', () => {
    const out = BLOCKS.gas!(ctx(gas))!;
    const c = gas.live.clearing;
    expect(c.available).toBe(true);
    if (!c.available) return;
    expect(out).toContain(`The worst clearing measured in tests uses ${n(gas.harness.worstClearing.gas)} gas`);
    expect(out).toContain(`the worst live batch so far (${gas.live.filled + gas.live.waiting} orders) used ${n(c.gasUsed)} of Reactive's ${n(gas.cap)}-gas cap`);
    expect(out).toContain(`](https://lasna.reactscan.net/tx/${c.tx})`);
    expect(out).toContain(n(gas.harness.heaviestOpsJob.gas));
    for (const s of gas.live.settles) if (s.available) expect(out).toContain(n(s.gasUsed));
  });

  it('says so when the live clearing could not be read, and is absent without the file', () => {
    const c = gas.live.clearing;
    const down: GasResult = { ...gas, live: { ...gas.live, clearing: { available: false, what: c.what, chain: 'lasna', tx: c.tx, reason: 'receipt not readable' } } };
    const out = BLOCKS.gas!(ctx(down))!;
    expect(out).toContain('The live figure is unavailable: receipt not readable.');
    expect(out).not.toContain('worst live batch');
    expect(BLOCKS.gas!(ctx(undefined))).toBeNull();
  });
});
