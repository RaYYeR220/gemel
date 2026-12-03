import { describe, expect, it } from 'vitest';
import { MissingKey, loadAccount } from '../src/keys.ts';

// A throwaway key, never funded.
const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

describe('keys', () => {
  it('loadAccount_readsEnvOnly', () => {
    const a = loadAccount('GEMEL_BENCH_KEY', { GEMEL_BENCH_KEY: KEY });
    expect(a.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(loadAccount('GEMEL_DEMO_KEY', { GEMEL_DEMO_KEY: KEY.slice(2) }).address).toBe(a.address);
  });

  it('loadAccount_missingOrMalformed_neverEchoesValue', () => {
    expect(() => loadAccount('GEMEL_BENCH_KEY', {})).toThrow(MissingKey);
    const bad = `${KEY.slice(0, 40)}zz`;
    try {
      loadAccount('GEMEL_DEPLOYER_KEY', { GEMEL_DEPLOYER_KEY: bad });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(MissingKey);
      expect((e as Error).message).toContain('GEMEL_DEPLOYER_KEY');
      expect((e as Error).message).not.toContain(bad.slice(2, 20));
    }
  });
});
