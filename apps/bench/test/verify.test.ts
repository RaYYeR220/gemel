import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toFunctionSelector } from 'viem';
import { describe, expect, it } from 'vitest';
import { gemelClearingAbi, gemelHookAbi } from '@gemel/sdk';
import { exitCodeOf, main, runChecks, short, type Check } from '../src/verify-onchain.ts';
import { BATCH_CLEARED, verifySetup, wrap } from './helpers/verifyReplay.ts';

const byName = (checks: Check[], name: string) => checks.find((c) => c.name === name)!;

describe('verify:onchain', () => {
  it('verify_priceRederived', async () => {
    const { gemel, transports } = verifySetup();
    const checks = await runChecks(gemel, { control: null, transports });
    expect(byName(checks, 'batch price').status).toBe('ok');
    expect(byName(checks, 'reserve change').status).toBe('ok');
    expect(byName(checks, 'fills').status).toBe('ok');
    expect(byName(checks, 'callback binding').status).toBe('ok');
    expect(byName(checks, 'one price').status).toBe('ok');
    expect(byName(checks, 'no debt').status).toBe('ok');
    // The recorded fixture predates the control pools: an honest skip, never a pass.
    expect(byName(checks, 'bytecode (control pools)').status).toBe('skipped');
    expect(exitCodeOf(checks)).toBe(0);
    for (const c of checks) expect(c.links.every((l) => l.startsWith('https://'))).toBe(true);
  });

  it('verify_tamperedPrice_fails', async () => {
    // Every logged BatchCleared reports a price one unit higher than the chain's.
    const { gemel, transports } = verifySetup((lasna) =>
      wrap(lasna, async (req, call) => {
        const res = await call();
        if (req.method !== 'eth_getLogs' || !Array.isArray(res)) return res;
        return res.map((l: { topics: string[]; data: string }) => {
          if (l.topics[0] !== BATCH_CLEARED) return l;
          const price = BigInt(`0x${l.data.slice(2, 66)}`) + 1n;
          return { ...l, data: `0x${price.toString(16).padStart(64, '0')}${l.data.slice(66)}` };
        });
      }),
    );
    const checks = await runChecks(gemel, { control: null, transports });
    const price = byName(checks, 'batch price');
    expect(price.status).toBe('fail');
    expect(price.detail).toMatch(/re-derived/);
    expect(exitCodeOf(checks)).toBe(1);
  });

  it('verify_noHistoricalState_skipped', async () => {
    const { gemel, transports } = verifySetup((lasna) =>
      wrap(lasna, async (req, call) => {
        const tag = Array.isArray(req.params) ? req.params[1] : undefined;
        if (req.method === 'eth_call' && typeof tag === 'string' && tag !== 'latest') throw new Error('missing trie node: historical state is not available');
        return call();
      }),
    );
    const checks = await runChecks(gemel, { control: null, transports, read: { sleep: async () => {} } });
    for (const name of ['batch price', 'reserve change', 'fills']) {
      const c = byName(checks, name);
      expect(c.status).toBe('skipped');
    }
    expect(byName(checks, 'batch price').detail).toMatch(/historical read failed/);
    expect(exitCodeOf(checks)).toBe(0);
  });

  it('verify_trailingNode_isRetried', async () => {
    // The first historical read and the first log query each fail as a node a block behind would refuse them.
    let calls = 0;
    const { gemel, transports } = verifySetup((lasna) =>
      wrap(lasna, async (req, call) => {
        const tag = Array.isArray(req.params) ? req.params[1] : undefined;
        if (req.method === 'eth_call' && typeof tag === 'string' && tag !== 'latest' && calls++ < 2) {
          throw new Error('Invalid parameters were provided to the RPC method');
        }
        return call();
      }),
    );
    const checks = await runChecks(gemel, { control: null, transports, read: { sleep: async () => {} } });
    expect(calls).toBeGreaterThan(2);
    for (const name of ['batch price', 'reserve change', 'fills']) expect(byName(checks, name).status).toBe('ok');
  });

  it('verify_runsWithoutKeys', () => {
    const tsx = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url));
    const script = fileURLToPath(new URL('./helpers/verifyOffline.ts', import.meta.url));
    const env: Record<string, string> = { PATH: process.env.PATH ?? '' };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const out = execFileSync(process.execPath, [tsx, script], { env, encoding: 'utf8' });
    expect(out).toMatch(/exit 0/);
  });
});

const selector = (abi: readonly { type: string; name?: string }[], name: string) =>
  toFunctionSelector(abi.find((x) => x.type === 'function' && x.name === name) as never);
const word = (n: bigint) => n.toString(16).padStart(64, '0');

/** Adds `by` to the first word of every eth_call result for `name` (a function of `abi`). */
const bumpCall = (abi: readonly { type: string; name?: string }[], name: string, by = 1n) => {
  const sel = selector(abi, name);
  return (t: Parameters<typeof wrap>[0]) =>
    wrap(t, async (req, call) => {
      const res = await call();
      const data = Array.isArray(req.params) ? (req.params[0] as { data?: string; input?: string }) : undefined;
      const input = data?.data ?? data?.input;
      if (req.method !== 'eth_call' || !input?.startsWith(sel) || typeof res !== 'string') return res;
      return `0x${word(BigInt(`0x${res.slice(2, 66)}`) + by)}${res.slice(66)}`;
    });
};

describe('verify:onchain negatives', () => {
  it('verify_tamperedReserveDelta_fails', async () => {
    const { gemel, transports } = verifySetup((lasna) =>
      wrap(lasna, async (req, call) => {
        const res = await call();
        if (req.method !== 'eth_getLogs' || !Array.isArray(res)) return res;
        return res.map((l: { topics: string[]; data: string }) => {
          if (l.topics[0] !== BATCH_CLEARED) return l;
          const d = l.data.slice(2);
          const w = (i: number) => d.slice(i * 64, (i + 1) * 64);
          // ammBaseDelta (word 3) one unit higher.
          const bumped = word(BigInt.asUintN(256, BigInt.asIntN(256, BigInt(`0x${w(3)}`)) + 1n));
          return { ...l, data: `0x${d.slice(0, 3 * 64)}${bumped}${d.slice(4 * 64)}` };
        });
      }),
    );
    const checks = await runChecks(gemel, { control: null, transports, maxWalkBack: 1 });
    expect(byName(checks, 'reserve change').status).toBe('fail');
    expect(exitCodeOf(checks)).toBe(1);
  });

  it('verify_tamperedFillAmount_fails', async () => {
    const { gemel, transports } = verifySetup(bumpCall(gemelClearingAbi, 'settledOut'));
    const checks = await runChecks(gemel, { control: null, transports });
    const fills = byName(checks, 'fills');
    expect(fills.status).toBe('fail');
    expect(exitCodeOf(checks)).toBe(1);
  });

  it('verify_tamperedHookPrice_fails', async () => {
    const setup = verifySetup();
    const bump = bumpCall(gemelHookAbi, 'lastPriceX96');
    const transports = { ...setup.transports, unichain: bump(setup.transports.unichain) };
    const checks = await runChecks(setup.gemel, { control: null, transports });
    expect(byName(checks, 'one price').status).toBe('fail');
    expect(exitCodeOf(checks)).toBe(1);
  });

  it('verify_deadline_skipsTheRest', async () => {
    const { gemel, transports } = verifySetup((lasna) => wrap(lasna, () => new Promise(() => {})));
    const t0 = Date.now();
    const checks = await runChecks(gemel, { control: null, transports, timeoutMs: 200 });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(checks.some((c) => c.status === 'skipped' && c.detail === 'deadline reached')).toBe(true);
    expect(checks.filter((c) => c.status === 'fail')).toHaveLength(0);
  });

  it('verify_errorsCarryOriginsOnly', () => {
    const e = new Error('request to https://rpc.example/key123/path failed (https://other.example/k?x=1)');
    expect(short(e)).toBe('request to https://rpc.example failed (https://other.example)');
    expect(short(e)).not.toMatch(/key123/);
  });

  it('verify_refusesBadTimeout', async () => {
    expect(await main(['--timeout', '0'], { out: () => {} })).toBe(2);
  });
});
