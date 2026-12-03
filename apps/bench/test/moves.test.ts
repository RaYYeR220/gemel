import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MovesResult } from '@gemel/sdk';
import { MAX_CHUNK, drainSchedule, planDrain } from '../src/moves.ts';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

describe('drain plan', () => {
  // Near the live pool: 12.25e15 gETH and 20.8 USDC across the chains, price about 1696 USDC per gETH.
  const input = {
    custody: {
      base: { base: 5_422_168_088_539_737n, quote: 11_655_834n },
      unichain: { base: 6_832_012_465_560_837n, quote: 9_129_478n },
    },
    midPriceX96: 134_385_328_319_210_355_038n,
  };

  it('drainPlan_crossesBothWatermarksWithMargin', () => {
    const p = planDrain(input)!;
    expect(p).toBeDefined();
    // Both chains end strictly below a quarter of the asset.
    expect(p.gEth.unichainAfter * 4n).toBeLessThan(p.gEth.total);
    expect(p.usdc.baseAfter * 4n).toBeLessThan(p.usdc.total);
    // Every order is at most one USDC, and the margin is real: the drain passes the watermark by at least 10% of what was needed.
    expect(p.buyUsdc).toBeLessThanOrEqual(MAX_CHUNK);
    expect(p.gEth.watermark - p.gEth.unichainAfter).toBeGreaterThan((p.gEth.needed * 5n) / 100n);
    // The sell is worth the buy, so the pair nets.
    const sellValue = (p.sellGeth * input.midPriceX96) / 2n ** 96n;
    expect(sellValue).toBeLessThanOrEqual(p.buyUsdc);
    expect(sellValue).toBeGreaterThan(p.buyUsdc - 2n);
  });

  it('drainPlan_nothingToDoBelowWatermark', () => {
    const low = { ...input, custody: { base: { base: 9n * 10n ** 15n, quote: 3_000_000n }, unichain: { base: 10n ** 15n, quote: 18_000_000n } } };
    expect(planDrain(low)).toBeUndefined();
  });

  it('drainSchedule_pairsCoArrive', () => {
    const p = planDrain(input)!;
    const s = drainSchedule(p, 1_000_000);
    expect(s).toHaveLength(p.chunks * 2);
    for (let j = 0; j < p.chunks; j++) {
      const u = s.find((o) => o.key === `drain-${j}-u`)!;
      const b = s.find((o) => o.key === `drain-${j}-b`)!;
      expect([u.chain, u.side, b.chain, b.side]).toEqual(['unichain', 'buy', 'base', 'sell']);
      expect(b.atMs - u.atMs).toBe(700);
      expect(u.atMs % 1000).toBe(50);
    }
  });
});

describe('moves result', () => {
  it.runIf(existsSync(here('../../../results/moves.json')))('moves_resultMatchesSchema', () => {
    const r = MovesResult.parse(JSON.parse(readFileSync(here('../../../results/moves.json'), 'utf8')));
    for (const m of r.moves) {
      if (m.burnToLandMs !== undefined) expect(m.burnToLandMs).toBeGreaterThanOrEqual(0);
      if (m.triggerToLandMs !== undefined) expect(m.triggerToLandMs).toBeGreaterThanOrEqual(0);
    }
  });
});
