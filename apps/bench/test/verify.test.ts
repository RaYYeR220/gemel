import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { exitCodeOf, runChecks, type Check } from '../src/verify-onchain.ts';
import { BATCH_CLEARED, verifySetup, wrap } from './helpers/verifyReplay.ts';

const byName = (checks: Check[], name: string) => checks.find((c) => c.name === name)!;

describe('verify:onchain', () => {
  it('verify_priceRederived', async () => {
    const { gemel, transports } = verifySetup();
    const checks = await runChecks(gemel, { transports });
    expect(byName(checks, 'batch price').status).toBe('ok');
    expect(byName(checks, 'reserve change').status).toBe('ok');
    expect(byName(checks, 'fills').status).toBe('ok');
    expect(byName(checks, 'callback binding').status).toBe('ok');
    expect(byName(checks, 'one price').status).toBe('ok');
    expect(byName(checks, 'no debt').status).toBe('ok');
    // Control pools are not deployed: an honest skip, never a pass.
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
    const checks = await runChecks(gemel, { transports });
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
    const checks = await runChecks(gemel, { transports });
    for (const name of ['batch price', 'reserve change', 'fills']) {
      const c = byName(checks, name);
      expect(c.status).toBe('skipped');
    }
    expect(byName(checks, 'batch price').detail).toMatch(/historical state/);
    expect(exitCodeOf(checks)).toBe(0);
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
