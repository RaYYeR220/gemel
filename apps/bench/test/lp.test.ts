import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LpResult, Q96 } from '@gemel/sdk';
import { sizeDeposit } from '../src/lp.ts';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

describe('lp round trip', () => {
  it('sizeDeposit_clearsBothMinimums', () => {
    // 1 USDC buys under 0.001 gETH at about 1700 USDC per gETH, so the USDC leg grows until the gETH leg clears.
    const mid = (1_700n * 10n ** 6n * Q96) / 10n ** 18n;
    const s = sizeDeposit(mid);
    expect(s.base).toBeGreaterThanOrEqual(10n ** 15n);
    expect(s.quote).toBeGreaterThan(1_000_000n);
    expect(s.quote).toBeLessThanOrEqual(2_000_000n);
    // Cheap gETH: the 1 USDC leg already clears both.
    expect(sizeDeposit((100n * 10n ** 6n * Q96) / 10n ** 18n).quote).toBe(1_000_000n);
    // Too dear: would need more than the cap.
    expect(() => sizeDeposit((5_000n * 10n ** 6n * Q96) / 10n ** 18n)).toThrow();
  });

  it.runIf(existsSync(here('../../../results/lp.json')))('lp_resultMatchesSchema', () => {
    const r = LpResult.parse(JSON.parse(readFileSync(here('../../../results/lp.json'), 'utf8')));
    expect(r.payouts.every((p) => p.status === 'paid')).toBe(true);
    expect(r.withdrawal.shares).toBe(r.mint.shares);
  });
});
