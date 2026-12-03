import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { custom, createPublicClient, encodeAbiParameters, encodeErrorResult, toFunctionSelector, RpcRequestError } from 'viem';
import { describe, expect, it } from 'vitest';
import { SafetyResult, gemelHookAbi, type SafetyControl } from '@gemel/sdk';
import { controlsPassed, judgeRefund, judgeRevert, replayRevert, revertName, summarizeForge } from '../src/safety.ts';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Two suites, five tests: 4 pass, 1 fails; one fuzz test of 10000 runs and one invariant of 256 runs x depth 64.
const HAND_TALLIED = {
  'test/A.t.sol:A': {
    test_results: {
      'test_one()': { status: 'Success', kind: { Unit: { gas: 1 } } },
      'test_two()': { status: 'Success', kind: { Unit: { gas: 2 } } },
      'testFuzz_x(uint256)': { status: 'Success', kind: { Fuzz: { runs: 10000 } } },
    },
  },
  'test/B.t.sol:B': {
    test_results: {
      'test_bad()': { status: 'Failure', kind: { Unit: { gas: 3 } } },
      'invariant_y()': { status: 'Success', kind: { Invariant: { runs: 256, calls: 16384, reverts: 0 } } },
    },
  },
};
const FALLBACK = { fuzzRuns: 1, invariantRuns: 1, invariantDepth: 1 };

describe('safety', () => {
  it('forgeJson_summary', () => {
    expect(summarizeForge(HAND_TALLIED, FALLBACK)).toEqual({
      suites: 2,
      tests: 5,
      passed: 4,
      failed: 1,
      fuzzRuns: 10000,
      invariantRuns: 256,
      invariantDepth: 64,
    });
    // A skipped test is neither a pass nor a failure.
    const skipped = { 'x:X': { test_results: { 'test_s()': { status: 'Skipped', kind: { Unit: { gas: 0 } } } } } };
    expect(summarizeForge(skipped, FALLBACK)).toMatchObject({ tests: 1, passed: 0, failed: 0, skipped: 1, fuzzRuns: 1 });
  });

  it.runIf(existsSync(here('../../../results/raw/forge-tests.json')))('forgeJson_summary_matchesCapture', () => {
    const text = readFileSync(here('../../../results/raw/forge-tests.json'), 'utf8');
    const count = (re: RegExp) => (text.match(re) ?? []).length;
    // Independent tally straight from the text: each test result carries one `"breakpoints"` and one
    // `"counterexample"` (null unless it failed); each suite one `"test_results"`.
    const s = summarizeForge(JSON.parse(text), FALLBACK);
    expect(s.tests).toBe(count(/"breakpoints":/g));
    expect(s.passed + (s.skipped ?? 0)).toBe(count(/"counterexample":\s*null/g));
    expect(s.failed).toBe(s.tests - count(/"counterexample":\s*null/g));
    expect(s.suites).toBe(count(/"test_results":/g));
  });

  it('negativeControl_decodesRevert', async () => {
    // The hook's own error, bare (a direct call) and wrapped the way the PoolManager and a router hand it back.
    const bare = encodeErrorResult({ abi: gemelHookAbi, errorName: 'TooEarly' });
    expect(revertName(bare)).toBe('TooEarly');
    const selector = toFunctionSelector('function ExactOutputNotSupported()');
    const wrapped = `0x90bfb865${encodeAbiParameters(
      [{ type: 'address' }, { type: 'bytes4' }, { type: 'bytes' }, { type: 'bytes' }],
      ['0x000000000000000000000000000000000000dEaD', '0x575e24b4', selector, '0x'],
    ).slice(2)}` as const;
    expect(revertName(wrapped)).toBe('ExactOutputNotSupported');
    expect(revertName('0xdeadbeef')).toBeUndefined();

    // An eth_call replay at the receipt's block: the node answers with an error carrying the revert data.
    const calls: unknown[] = [];
    const client = createPublicClient({
      transport: custom({
        async request({ method, params }) {
          calls.push({ method, params });
          if (method === 'eth_call') {
            throw new RpcRequestError({ body: { method, params }, url: 'x', error: { code: 3, message: 'execution reverted', data: bare } });
          }
          throw new Error(`unexpected ${method}`);
        },
      }),
    });
    const r = await replayRevert(client, {
      from: '0x000000000000000000000000000000000000dEaD',
      to: '0x000000000000000000000000000000000000bEEF',
      data: '0x',
      block: 66_800_000n,
    });
    expect(r.error).toBe('TooEarly');
    expect(r.replay).toBe('block');
    expect((calls[0] as { params: unknown[] }).params[1]).toBe('0x3fb4980');
  });

  it('negativeControl_decodesRevert_liveCapture', async () => {
    // A control as it landed: status 0 with little gas used, and the node's eth_call answer at its block.
    const fx = JSON.parse(readFileSync(here('./fixtures/negative-control-live.json'), 'utf8'));
    expect(fx.receipt.status).toBe('0x0');
    const seen: { method: string; params: unknown[] }[] = [];
    const client = createPublicClient({
      transport: custom({
        async request({ method, params }) {
          seen.push({ method, params: params as unknown[] });
          throw new RpcRequestError({ body: { method, params }, url: 'x', error: fx.ethCallAtBlock });
        },
      }),
    });
    const r = await replayRevert(client, { ...fx.call, block: BigInt(fx.receipt.blockNumber) });
    expect(r.error).toBe('TooEarly');
    expect(r.replay).toBe('block');
    expect(seen[0].params[1]).toBe(fx.receipt.blockNumber);
    expect(judgeRevert('TooEarly', { status: fx.receipt.status === '0x1' ? 'success' : 'reverted', error: r.error }).ok).toBe(true);
  });

  it('safety_okOnlyWhenExpected', () => {
    // A revert control is ok only for a revert with the named error.
    expect(judgeRevert('TooEarly', { status: 'reverted', error: 'TooEarly' }).ok).toBe(true);
    const unexpectedSuccess = judgeRevert('TooEarly', { status: 'success' });
    expect(unexpectedSuccess.ok).toBe(false);
    expect(unexpectedSuccess.observed).toContain('succeeded');
    expect(judgeRevert('TooEarly', { status: 'reverted', error: 'NotPending' }).ok).toBe(false);
    expect(judgeRevert('TooEarly', { status: 'reverted' }).ok).toBe(false);
    // A refund control needs the Refunded status and the input back.
    expect(judgeRefund({ status: 3, inputBefore: 5n, inputAfter: 5n, waitedSec: 130 }).ok).toBe(true);
    expect(judgeRefund({ status: 2, inputBefore: 5n, inputAfter: 4n, waitedSec: 3 }).ok).toBe(false);
    expect(judgeRefund({ status: 3, inputBefore: 5n, inputAfter: 4n, waitedSec: 130 }).ok).toBe(false);
    expect(judgeRefund({ status: 1, inputBefore: 5n, inputAfter: 4n, waitedSec: 420 }).ok).toBe(false);
    // A skipped control is never a pass, and a missing one fails the count.
    const row = (name: string, ok: boolean, skipped?: true): SafetyControl => ({ name, chain: 'base', txHash: null, expect: 'revert', observed: '', ok, ...(skipped ? { skipped } : {}) });
    const all = ['reclaimTooEarly', 'limitNeverViolated', 'exactOutputRejected', 'missingHookDataRejected', 'belowMinimumRejected', 'unpayableRecipientRejected'];
    expect(controlsPassed(all.map((n) => row(n, true)))).toMatchObject({ passed: 6, of: 6 });
    expect(controlsPassed([...all.slice(0, 5).map((n) => row(n, true)), row(all[5], false, true)])).toMatchObject({ passed: 5, failed: [all[5]] });
    expect(controlsPassed(all.slice(0, 4).map((n) => row(n, true))).passed).toBe(4);
  });

  it.runIf(existsSync(here('../../../results/safety.json')))('safety_resultMatchesSchema', () => {
    const r = SafetyResult.parse(JSON.parse(readFileSync(here('../../../results/safety.json'), 'utf8')));
    expect(r.live.filter((x) => x.ok && x.skipped)).toEqual([]);
    expect(r.forge.failed).toBe(0);
  });
});
