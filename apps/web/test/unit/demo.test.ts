import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { keccak256, toHex } from 'viem';
import {
  MIN_BUY_IN,
  Q96,
  quoteFromState,
  type ChainKey,
  type GemelStatus,
  type Hex,
  type Holdings,
  type MathOrder,
  type MoveTrace,
  type SwapIntent,
  type SwapParams,
} from '@gemel/sdk';
import { describe, expect, it } from 'vitest';
import type { DemoResultDTO, DrainRefusalDTO } from '@/lib/dto';
import { readFixture } from '@/lib/server/gemel';
import {
  BUY_IN,
  CONTROL_NOT_DEPLOYED,
  SELL_IN,
  burstSchedule,
  chooseSide,
  controlAvailability,
  drainSizing,
  runControl,
  type ControlPort,
} from '@/lib/server/demo/actions';
import { evaluateGuard } from '@/lib/server/demo/guard';
import { demoButtons, handleDemo, redact, type DemoDeps } from '@/lib/server/demo/handler';
import { Limiter, clientIp, demoConfig } from '@/lib/server/demo/limits';
import { Busy, NonceKeeper, demoConfigured, type DemoSigner } from '@/lib/server/demo/signer';

const E18 = 10n ** 18n;
const status = (): GemelStatus => readFixture<GemelStatus>('status');

/** The fixture pool with each chain's free gETH set (the pool's reserve kept equal to their sum). */
function withCustody(base: bigint, unichain: bigint, s: GemelStatus = status()): GemelStatus {
  s.chains.base.mirror.free.base = base;
  s.chains.unichain.mirror.free.base = unichain;
  s.reserves = { ...s.reserves, base: base + unichain };
  return s;
}

const HOLD: Record<ChainKey, Holdings> = {
  base: { eth: 2n * 10n ** 15n, usdc: 1_100_000n, gEth: 50n * 10n ** 15n },
  unichain: { eth: 4n * 10n ** 15n, usdc: 1_900_000n, gEth: 50n * 10n ** 15n },
};

interface Signed {
  chain: ChainKey;
  nonce: number;
  p: SwapParams;
}

/** A demo signer that signs and sends nothing real: it records every signature and broadcast, with the fake clock. */
function fakeSigner(clock: { t: number }, s: GemelStatus, holdings = HOLD, pending: Record<ChainKey, number> = { base: 19, unichain: 14 }) {
  const signed: Signed[] = [];
  const broadcasts: { chain: ChainKey; nonce: number; atMs: number; hash: Hex }[] = [];
  const raws = new Map<Hex, Signed>();
  const ids: Record<ChainKey, bigint> = { base: 100n, unichain: 200n };
  const signer: DemoSigner = {
    address: '0x7F07B543dddB2301dfb4EeF7c061aaCAC6564E67',
    quote: async (intent: SwapIntent, extra: readonly MathOrder[] = []) => quoteFromState(s.reserves, intent, extra),
    signSwap: async (p, nonce) => {
      const raw = toHex(`${p.chain}:${nonce}:${p.side}:${p.amountIn}`);
      const rec = { chain: p.chain, nonce, p };
      signed.push(rec);
      raws.set(raw, rec);
      return raw;
    },
    broadcast: async (chain, raw) => {
      const rec = raws.get(raw)!;
      const hash = keccak256(raw);
      broadcasts.push({ chain, nonce: rec.nonce, atMs: clock.t, hash });
      await Promise.resolve();
      return hash;
    },
    placedBy: async (chain, txHash, sentAtMs) => ({
      chain,
      orderId: ++ids[chain],
      txHash,
      blockNumber: 1n,
      originTsMs: sentAtMs + 200,
      resolutionMs: chain === 'base' ? 200 : 1000,
      sentAtMs,
    }),
    // A lagging endpoint: the pending count never moves on its own.
    pendingNonce: async (chain) => {
      await new Promise((r) => setTimeout(r, 1));
      return pending[chain];
    },
    holdings: async (chain) => holdings[chain],
    status: async () => s,
    inventoryMoves: async () => [],
  } as DemoSigner;
  return { signer, signed, broadcasts };
}

const MOVE: MoveTrace = {
  asset: 'gETH',
  id: 7n,
  fromChain: 'unichain',
  toChain: 'base',
  amount: 2n * 10n ** 15n,
  requestedLasnaBlock: 9_900_000n,
  outTx: `0x${'ab'.repeat(32)}`,
  inTx: `0x${'cd'.repeat(32)}`,
  status: 'in',
};

function deps(over: { status?: GemelStatus; holdings?: Record<ChainKey, Holdings>; env?: Record<string, string>; startMs?: number } = {}) {
  const s = over.status ?? status();
  const holdings = over.holdings ?? HOLD;
  const clock = { t: over.startMs ?? Date.UTC(2026, 11, 4, 12, 0, 0, 300) };
  const fake = fakeSigner(clock, s, holdings);
  const config = demoConfig(over.env ?? {});
  const keeper = new NonceKeeper((c) => fake.signer.pendingNonce(c));
  const logs: string[] = [];
  const d: DemoDeps = {
    config,
    limiter: new Limiter(config),
    configured: () => true,
    signer: () => fake.signer,
    nonces: () => keeper,
    guardInput: async () => ({ status: s, stale: false, holdings, rcFloorWei: config.rcFloorWei }),
    lastMove: async () => MOVE,
    control: () =>
      controlAvailability(undefined, () => {
        throw new Error('control pools: not deployed');
      }),
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    spent: () => {},
    log: (l) => logs.push(l),
  };
  return { d, fake, clock, logs };
}

describe('limits', () => {
  it('limits_perIpPerMinute', () => {
    const l = new Limiter({ perMinute: 6, perDay: 30, dailyCap: 60 });
    const t0 = 1_000_000_000;
    for (let i = 0; i < 6; i++) {
      expect(l.check('1.2.3.4', t0 + i * 5000, 1)).toEqual({ ok: true });
      l.commit('1.2.3.4', t0 + i * 5000, 1);
    }
    const seventh = l.check('1.2.3.4', t0 + 40_000, 1);
    expect(seventh.ok).toBe(false);
    if (!seventh.ok) {
      expect(seventh.reason).toBe('ip-minute');
      expect(seventh.retryAfterSec).toBeGreaterThan(0);
      expect(seventh.retryAfterSec).toBe(20);
    }
    // Another visitor is not held up, and the first one is free again once the first click is a minute old.
    expect(l.check('5.6.7.8', t0 + 40_000, 1)).toEqual({ ok: true });
    expect(l.check('1.2.3.4', t0 + 60_000, 1)).toEqual({ ok: true });
  });

  it('limits_perIpPerDay', () => {
    const l = new Limiter({ perMinute: 6, perDay: 3, dailyCap: 60 });
    const t0 = Date.UTC(2026, 11, 4, 23, 0, 0);
    for (let i = 0; i < 3; i++) l.commit('ip', t0 + i * 61_000, 1);
    const r = l.check('ip', t0 + 10 * 60_000, 1);
    expect(r).toMatchObject({ ok: false, reason: 'ip-day' });
    if (!r.ok) expect(r.retryAfterSec).toBe(50 * 60);
    expect(l.check('ip', Date.UTC(2026, 11, 5, 0, 0, 1), 1)).toEqual({ ok: true });
  });

  it('limits_dailyCapCountsBurstAsTen', () => {
    const l = new Limiter({ perMinute: 6, perDay: 30, dailyCap: 60 });
    const t0 = Date.UTC(2026, 11, 4, 12, 0, 0);
    for (let i = 0; i < 6; i++) {
      expect(l.check(`10.0.0.${i}`, t0 + i, 10)).toEqual({ ok: true });
      l.commit(`10.0.0.${i}`, t0 + i, 10);
    }
    expect(l.ordersToday(t0 + 10)).toBe(60);
    const seventh = l.check('10.0.0.99', t0 + 10, 10);
    expect(seventh).toMatchObject({ ok: false, reason: 'daily-cap' });
    if (!seventh.ok) expect(seventh.retryAfterSec).toBe(12 * 3600);
    // Even a single order is refused once the cap is reached; the next UTC day starts from zero.
    expect(l.check('10.0.0.99', t0 + 10, 1)).toMatchObject({ ok: false, reason: 'daily-cap' });
    expect(l.check('10.0.0.99', Date.UTC(2026, 11, 5), 10)).toEqual({ ok: true });
  });

  it('limits_clientIp', () => {
    expect(clientIp(new Headers({ 'x-real-ip': '9.9.9.9', 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }))).toBe('9.9.9.9');
    expect(clientIp(new Headers({ 'x-forwarded-for': ' 1.1.1.1 , 2.2.2.2' }))).toBe('1.1.1.1');
    expect(clientIp(new Headers())).toBe('unknown');
  });

  it('limits_configFromEnv', () => {
    const c = demoConfig({ DEMO_DAILY_CAP: '60', DEMO_IP_PER_MIN: '6', DEMO_IP_PER_DAY: '30', DEMO_RC_FLOOR_LREACT: '3', DEMO_DRAIN_MAX_USDC: '6' });
    expect(c).toEqual({ perMinute: 6, perDay: 30, dailyCap: 60, rcFloorWei: 3n * E18, drainMaxUsdc: 6_000_000n });
    expect(demoConfig({ DEMO_RC_FLOOR_LREACT: '2.5', DEMO_DRAIN_MAX_USDC: 'lots' })).toMatchObject({ rcFloorWei: 25n * 10n ** 17n, drainMaxUsdc: 6_000_000n });
  });
});

describe('guard', () => {
  it('demo_refusesBelowRcFloor', async () => {
    const s = status();
    s.rc.balance = 29n * 10n ** 17n; // 2.9 lREACT, floor 3
    const { d, fake } = deps({ status: s });
    const res = await handleDemo('swap-base', '1.2.3.4', d);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'refused', reason: 'rc-balance' });
    expect(fake.signed).toHaveLength(0);
    expect(fake.broadcasts).toHaveLength(0);
    expect(d.limiter.ordersToday(d.now())).toBe(0);
    const buttons = await demoButtons(d);
    expect(buttons.buttons['swap-base']).toEqual({ ok: false, reason: 'rc-balance' });
    expect(buttons.buttons.burst).toEqual({ ok: false, reason: 'rc-balance' });
  });

  it('demo_guardReasons', () => {
    const input = (patch: (s: GemelStatus) => void, holdings = HOLD, stale = false) => {
      const s = status();
      patch(s);
      return { status: s, stale, holdings, rcFloorWei: 3n * E18 };
    };
    const none = () => {};
    expect(evaluateGuard(input(none), 'base')).toEqual({ ok: true });
    expect(evaluateGuard(input(none, HOLD, true), 'base')).toEqual({ ok: false, reason: 'stale' });
    expect(evaluateGuard(input((s) => (s.rc.paused = true)), 'base')).toEqual({ ok: false, reason: 'paused' });
    expect(evaluateGuard(input((s) => (s.rc.debt = 1n)), 'base')).toEqual({ ok: false, reason: 'rc-debt' });
    expect(evaluateGuard(input((s) => (s.chains.unichain.proxyDebt = 1n)), 'base')).toEqual({ ok: true });
    expect(evaluateGuard(input((s) => (s.chains.unichain.proxyDebt = 1n)), 'both')).toEqual({ ok: false, reason: 'proxy-debt' });
    const poor = { ...HOLD, base: { ...HOLD.base, usdc: 400_000n } };
    // Without a plan every floor applies; with one, only the inputs the orders take.
    expect(evaluateGuard(input(none, poor), 'base')).toEqual({ ok: false, reason: 'signer-funds' });
    expect(evaluateGuard(input(none, poor), 'base', [{ chain: 'base', side: 'sell', amountIn: SELL_IN }])).toEqual({ ok: true });
    expect(evaluateGuard(input(none, poor), 'base', [{ chain: 'base', side: 'buy', amountIn: BUY_IN }])).toEqual({ ok: false, reason: 'signer-funds' });
    const noGas = { ...HOLD, base: { ...HOLD.base, eth: 4n * 10n ** 14n } };
    expect(evaluateGuard(input(none, noGas), 'base', [{ chain: 'base', side: 'sell', amountIn: SELL_IN }])).toEqual({ ok: false, reason: 'signer-funds' });
    // Five buys need 1 USDC, more than the 0.5 USDC floor.
    const fiveBuys = Array.from({ length: 5 }, () => ({ chain: 'base' as const, side: 'buy' as const, amountIn: BUY_IN }));
    const ninety = { ...HOLD, base: { ...HOLD.base, usdc: 900_000n } };
    expect(evaluateGuard(input(none, ninety), 'base', fiveBuys)).toEqual({ ok: false, reason: 'signer-funds' });
  });
});

describe('nonces', () => {
  it('demo_concurrentClicks_serializedNonces', async () => {
    const { d, fake } = deps();
    const [a, b] = await Promise.all([handleDemo('swap-base', '1.1.1.1', d), handleDemo('swap-base', '2.2.2.2', d)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const nonces = fake.broadcasts.map((x) => x.nonce).sort((x, y) => x - y);
    expect(nonces).toEqual([19, 20]);
    expect(new Set(fake.signed.map((x) => x.nonce)).size).toBe(2);
    const ra = (await a.json()) as DemoResultDTO;
    const rb = (await b.json()) as DemoResultDTO;
    expect(ra.orders).toHaveLength(1);
    expect(rb.orders).toHaveLength(1);
    expect(ra.orders[0].orderId).not.toBe(rb.orders[0].orderId);
  });

  it('withNonce_retriesOnceOnNonceTooLow', async () => {
    const keeper = new NonceKeeper(async () => 5);
    const seen: number[] = [];
    const r = await keeper.withNonce('base', async (n) => {
      seen.push(n);
      if (seen.length === 1) throw new Error('nonce too low: next nonce 6, tx nonce 5');
      return n;
    });
    expect(r).toBe(6);
    expect(seen).toEqual([5, 6]);
    // A second refusal is not retried again.
    const twice = keeper.withNonce('base', async () => {
      throw new Error('replacement transaction underpriced');
    });
    await expect(twice).rejects.toThrow(/underpriced/);
    // Other errors are never retried.
    let calls = 0;
    await expect(
      keeper.withNonce('base', async () => {
        calls++;
        throw new Error('insufficient funds');
      }),
    ).rejects.toThrow(/insufficient/);
    expect(calls).toBe(1);
  });

  it('withNonce_trustsEndpointAfterFailedSend', async () => {
    const keeper = new NonceKeeper(async () => 10);
    await keeper.withNonce('base', async (n) => keeper.sent('base', n));
    expect(await keeper.withNonce('base', async (n) => n)).toBe(11);
    keeper.unsent('base');
    expect(await keeper.withNonce('base', async (n) => n)).toBe(10);
  });

  it('withNonce_busyWhenHeld', async () => {
    const keeper = new NonceKeeper(async () => 0, { lockTimeoutMs: 30 });
    let release!: () => void;
    const held = keeper.withNonce('unichain', () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 5));
    const second = keeper.withNonce('unichain', async (n) => n);
    await expect(second).rejects.toBeInstanceOf(Busy);
    // Another chain is not held up, and the queue moves on once the holder is done.
    expect(await keeper.withNonce('base', async (n) => n)).toBe(0);
    release();
    await held;
    expect(await keeper.withNonce('unichain', async (n) => n)).toBe(0);
  });
});

describe('burst', () => {
  it('burst_timing', async () => {
    const { d, fake } = deps({ startMs: Date.UTC(2026, 11, 4, 12, 0, 0, 300) });
    const res = await handleDemo('burst', '1.2.3.4', d);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DemoResultDTO;
    const uni = fake.broadcasts.filter((b) => b.chain === 'unichain');
    const base = fake.broadcasts.filter((b) => b.chain === 'base');
    expect(uni).toHaveLength(5);
    expect(base).toHaveLength(5);
    const uniAt = Date.UTC(2026, 11, 4, 12, 0, 1, 50);
    expect(uni.every((b) => b.atMs === uniAt)).toBe(true);
    expect(uniAt % 1000).toBe(50);
    expect(base.every((b) => b.atMs === uniAt + 700)).toBe(true);
    expect(uni.map((b) => b.nonce)).toEqual([14, 15, 16, 17, 18]);
    expect(base.map((b) => b.nonce)).toEqual([19, 20, 21, 22, 23]);
    // Opposite sides: Base buys, Unichain sells, every one of them a demo-sized order with a minimum fill.
    const sides = (c: ChainKey) => new Set(fake.signed.filter((x) => x.chain === c).map((x) => x.p.side));
    expect(sides('base')).toEqual(new Set(['buy']));
    expect(sides('unichain')).toEqual(new Set(['sell']));
    expect(fake.signed.every((x) => x.p.amountIn === (x.p.side === 'buy' ? BUY_IN : SELL_IN) && (x.p.minOut ?? 0n) > 0n)).toBe(true);
    expect(body.orders).toHaveLength(10);
    expect(body.orders.filter((o) => o.chain === 'base' && o.side === 'buy')).toHaveLength(5);
    expect(body.orders.filter((o) => o.chain === 'unichain' && o.side === 'sell')).toHaveLength(5);
    expect(body.note).toContain(':01.050');
    expect(d.limiter.ordersToday(d.now())).toBe(10);
  });

  it('burst_scheduleIsNextSecondPlus50', () => {
    expect(burstSchedule(5_000)).toEqual({ unichainAtMs: 6_050, baseAtMs: 6_750 });
    expect(burstSchedule(5_999)).toEqual({ unichainAtMs: 6_050, baseAtMs: 6_750 });
    expect(burstSchedule(6_040)).toEqual({ unichainAtMs: 7_050, baseAtMs: 7_750 });
  });

  it('burst_swapsSidesWhenBaseIsShortOfUsdc', async () => {
    const holdings = { base: { ...HOLD.base, usdc: 300_000n }, unichain: { ...HOLD.unichain, usdc: 1_900_000n } };
    const { d, fake } = deps({ holdings });
    const res = await handleDemo('burst', '1.2.3.4', d);
    expect(res.status).toBe(200);
    expect(new Set(fake.signed.filter((x) => x.chain === 'unichain').map((x) => x.p.side))).toEqual(new Set(['buy']));
    expect(new Set(fake.signed.filter((x) => x.chain === 'base').map((x) => x.p.side))).toEqual(new Set(['sell']));
  });
});

describe('side', () => {
  it('sideChoice_rule', () => {
    const mid = status().midPriceX96;
    const worth = (gEth: bigint) => (gEth * mid) / Q96;
    // The demo key today: 0.05 gETH is worth far more than its ~1 USDC, so it sells.
    expect(chooseSide({ gEth: 50n * 10n ** 15n, usdc: 1_100_000n }, mid)).toBe('sell');
    expect(chooseSide({ gEth: 0n, usdc: 1_000_000n }, mid)).toBe('buy');
    const g = 300_000_000_000_000n;
    expect(chooseSide({ gEth: g, usdc: worth(g) + 1n }, mid)).toBe('buy');
    expect(chooseSide({ gEth: g, usdc: worth(g) }, mid)).toBe('sell');
  });

  it('demo_swapUsesChosenSideAndFixedSize', async () => {
    const { d, fake } = deps();
    const res = await handleDemo('swap-unichain', '1.2.3.4', d);
    expect(res.status).toBe(200);
    expect(fake.signed).toHaveLength(1);
    expect(fake.signed[0]).toMatchObject({ chain: 'unichain', nonce: 14, p: { side: 'sell', amountIn: SELL_IN, deadline: 0 } });
    const quoted = quoteFromState(status().reserves, { side: 'sell', amountIn: SELL_IN });
    expect(fake.signed[0].p.minOut).toBe((quoted.amountOut * 9600n) / 10_000n);
  });
});

describe('drain', () => {
  const near = () => withCustody(3_500_000_000_000_000n, 8_947_886_616_723_725n);

  it('drain_sizingCrossesWatermarkByTenPercent', () => {
    const s = near();
    const z = drainSizing(s);
    if ('notNeeded' in z) throw new Error('expected a sizing');
    const { have, total, outMin, amountInMin, amountIn, expectedOut } = z;
    // Smallest payout that crosses: 4 · (have − out) < total − out holds at outMin, not at outMin − 1.
    expect(4n * (have - outMin) < total - outMin).toBe(true);
    expect(4n * (have - (outMin - 1n)) < total - (outMin - 1n)).toBe(false);
    // Smallest buy whose exact quote pays it.
    const pays = (a: bigint) => quoteFromState(s.reserves, { side: 'buy', amountIn: a }).amountOut;
    expect(pays(amountInMin!)).toBeGreaterThanOrEqual(outMin);
    expect(pays(amountInMin! - 1n)).toBeLessThan(outMin);
    expect(amountIn).toBe((amountInMin! * 11n + 9n) / 10n);
    expect(expectedOut).toBe(pays(amountIn!));
    expect(4n * (have - expectedOut!) < total - expectedOut!).toBe(true);
    // About a dollar on the fixture pool: well inside the demo cap.
    expect(amountIn!).toBeGreaterThan(MIN_BUY_IN);
    expect(amountIn!).toBeLessThan(2_000_000n);
  });

  it('drain_refusesAboveCap', async () => {
    // Base holds about 43% of the gETH: crossing a quarter takes a buy of about 7 USDC on this thin pool.
    const s = withCustody(5_335_000_000_000_000n, 7_112_886_616_723_725n);
    const z = drainSizing(s);
    if ('notNeeded' in z) throw new Error('expected a sizing');
    expect(z.amountIn!).toBeGreaterThan(6_500_000n);
    expect(z.amountIn!).toBeLessThan(7_500_000n);

    const rich = { ...HOLD, base: { ...HOLD.base, usdc: 10_000_000n } };
    const capped = deps({ status: s, holdings: rich, env: { DEMO_DRAIN_MAX_USDC: '6' } });
    const res = await handleDemo('drain-base', '1.2.3.4', capped.d);
    expect(res.status).toBe(409);
    const body = (await res.json()) as DrainRefusalDTO;
    expect(body).toMatchObject({
      error: 'drain-over-cap',
      needUsdc: z.amountIn!.toString(),
      capUsdc: '6000000',
      signerUsdc: '10000000',
      custody: { base: { gEth: '5335000000000000' }, unichain: { gEth: '7112886616723725' } },
      watermarkBps: 2500,
      lastMove: { id: '7', asset: 'gETH', outTx: MOVE.outTx, inTx: MOVE.inTx },
    });
    expect(body.baseShareBps).toBe(4285);
    expect(capped.fake.signed).toHaveLength(0);
    expect(capped.d.limiter.ordersToday(capped.d.now())).toBe(0);

    expect((await demoButtons(capped.d)).buttons['drain-base']).toEqual({ ok: true, overCap: true, limitedBy: 'cap', needUsdc: z.amountIn!.toString() });

    // The signer's own USDC caps it too.
    const poor = deps({ status: s, env: { DEMO_DRAIN_MAX_USDC: '8' } });
    expect((await handleDemo('drain-base', '1.2.3.4', poor.d)).status).toBe(409);
    expect((await demoButtons(poor.d)).buttons['drain-base']).toMatchObject({ ok: true, overCap: true, limitedBy: 'signer' });

    // Under both, it sends exactly that one Base buy.
    const ok = deps({ status: s, holdings: rich, env: { DEMO_DRAIN_MAX_USDC: '8' } });
    const sent = await handleDemo('drain-base', '1.2.3.4', ok.d);
    expect(sent.status).toBe(200);
    expect(ok.fake.signed).toHaveLength(1);
    expect(ok.fake.signed[0]).toMatchObject({ chain: 'base', p: { side: 'buy', amountIn: z.amountIn } });
  });

  it('drain_liveSizedPoolIsOverCap', () => {
    // The pool as read on 3 Dec: Base 0.00542 of 0.01225 gETH, 20.79 USDC on the curve.
    const s = withCustody(5_422_160_000_000_000n, 6_832_010_000_000_000n);
    s.reserves = { base: 12_254_180_000_000_000n, quote: 20_785_312n };
    const z = drainSizing(s);
    if ('notNeeded' in z) throw new Error('expected a sizing');
    expect(z.amountIn!).toBeGreaterThan(6_000_000n);
  });

  it('drain_notNeededBelowWatermark', async () => {
    const s = withCustody(3_000_000_000_000_000n, 9_447_886_616_723_725n);
    expect('notNeeded' in drainSizing(s)).toBe(true);
    const { d, fake } = deps({ status: s });
    const res = await handleDemo('drain-base', '1.2.3.4', d);
    expect(res.status).toBe(409);
    expect(((await res.json()) as DrainRefusalDTO).error).toBe('drain-not-needed');
    expect(fake.signed).toHaveLength(0);
  });
});

describe('control', () => {
  it('control_disabledUntilPlainPoolsExist', async () => {
    const { d, fake } = deps();
    const res = await handleDemo('control', '1.2.3.4', d);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'not-deployed', note: CONTROL_NOT_DEPLOYED });
    expect(fake.signed).toHaveLength(0);
    expect(d.limiter.ordersToday(d.now())).toBe(0);
    expect((await demoButtons(d)).buttons.control).toEqual({ ok: false, reason: 'not-deployed', note: 'plain pools not deployed yet' });
    // The real deployment record has no control pools yet either.
    expect(controlAvailability()).toEqual({ ok: false, note: CONTROL_NOT_DEPLOYED });
  });

  it('control_reportsGapAndLpLoss', async () => {
    const gaps = [120.5, 3.25];
    const port: ControlPort = {
      swap: async () => `0x${'11'.repeat(32)}`,
      prices: async () => ({ gapBps: gaps.shift()! }),
      arbStep: async () => ({ txs: [`0x${'22'.repeat(32)}`, `0x${'33'.repeat(32)}`], profitQuote: 1234n }),
    };
    expect(await runControl(port)).toEqual({
      swapTx: `0x${'11'.repeat(32)}`,
      gapBpsBefore: 120.5,
      gapBpsAfter: 3.25,
      arbTxs: [`0x${'22'.repeat(32)}`, `0x${'33'.repeat(32)}`],
      lpLossQuote: '1234',
    });
  });
});

describe('demo handler', () => {
  it('demo_rateLimitedClickAnswers429', async () => {
    const { d } = deps({ env: { DEMO_IP_PER_MIN: '1' } });
    expect((await handleDemo('swap-base', '1.2.3.4', d)).status).toBe(200);
    const res = await handleDemo('swap-base', '1.2.3.4', d);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await res.json()).toMatchObject({ error: 'rate-limited', reason: 'ip-minute' });
  });

  it('demo_notConfigured', async () => {
    const { d } = deps();
    d.configured = () => false;
    const res = await handleDemo('swap-base', '1.2.3.4', d);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'not-configured' });
    expect(demoConfigured({})).toBe(false);
    expect(demoConfigured({ GEMEL_DEMO_KEY: 'nope' })).toBe(false);
    expect(demoConfigured({ GEMEL_DEMO_KEY: `0x${'1'.repeat(64)}` })).toBe(true);
    expect(demoConfigured({ GEMEL_DEMO_KEY: '1'.repeat(64) })).toBe(true);
  });

  it('demo_sendFailureSaysNothingOfTheKey', async () => {
    const { d, fake, logs } = deps();
    const secret = `0x${'9'.repeat(64)}`;
    fake.signer.broadcast = async () => {
      throw new Error(`rpc refused ${secret}\nmore detail`);
    };
    const res = await handleDemo('swap-base', '1.2.3.4', d);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text.includes('9999')).toBe(false);
    expect(logs.join('\n').includes(secret)).toBe(false);
    expect(redact(new Error(`x ${secret}`))).toBe('Error: x 0x9999…');
  });
});

describe('key hygiene', () => {
  const root = join(__dirname, '..', '..');
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });

  it('demo_keyNeverInClientCode', () => {
    const sources = ['components', 'lib/client', 'app']
      .flatMap((d) => walk(join(root, d)))
      .filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes(`${join('app', 'api')}`));
    const client = sources.filter((f) => {
      const text = readFileSync(f, 'utf8');
      return text.includes("'use client'") || f.includes(join(root, 'components')) || f.includes(join(root, 'lib', 'client'));
    });
    expect(client.length).toBeGreaterThan(5);
    for (const f of client) {
      const text = readFileSync(f, 'utf8');
      expect(text.includes('GEMEL_DEMO_KEY'), f).toBe(false);
      expect(/from '@\/lib\/server/.test(text), f).toBe(false);
    }
    // The signer module refuses to be bundled for the browser at all.
    for (const m of ['signer', 'guard', 'actions', 'handler']) {
      expect(readFileSync(join(root, 'lib', 'server', 'demo', `${m}.ts`), 'utf8').startsWith("import 'server-only';")).toBe(true);
    }
  });

  it('demo_keyNeverInBuiltClientChunks', () => {
    const dir = join(root, '.next', 'static');
    if (!existsSync(dir)) {
      console.warn('no production build in .next: run `next build` first to scan the client chunks');
      return;
    }
    const chunks = walk(dir).filter((f) => f.endsWith('.js'));
    expect(chunks.length).toBeGreaterThan(0);
    const key = process.env.GEMEL_DEMO_KEY?.trim();
    for (const f of chunks) {
      const text = readFileSync(f, 'utf8');
      expect(text.includes('GEMEL_DEMO_KEY'), f).toBe(false);
      if (key) {
        // Booleans only: a failure must not print the key.
        expect(text.includes(key.replace(/^0x/, ''))).toBe(false);
      }
    }
  });
});
