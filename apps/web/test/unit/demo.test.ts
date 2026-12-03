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
import type { DemoResultDTO, DemoStatusDTO, DrainRefusalDTO } from '@/lib/dto';
import { readFixture } from '@/lib/server/gemel';
import {
  BUY_IN,
  CONTROL_NOT_DEPLOYED,
  InFlight,
  SELL_IN,
  burstSchedule,
  chooseSide,
  controlAvailability,
  drainSizing,
  type ControlPort,
} from '@/lib/server/demo/actions';
import { evaluateGuard, type GuardInput, type MoveGate } from '@/lib/server/demo/guard';
import { demoButtons, handleDemo, redact, type DemoDeps } from '@/lib/server/demo/handler';
import { Limiter, clientIp, demoConfig, visitorKey } from '@/lib/server/demo/limits';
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

/** A distinct transaction hash per number. */
const H = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

interface Signed {
  chain: ChainKey;
  nonce: number;
  p: SwapParams;
}

/** How the fake chain answers the receipt wait for the `i`-th broadcast (0-based): placed by default. */
type Receipt = 'placed' | 'hang' | 'revert' | 'slow';

/** A demo signer that signs and sends nothing real: it records every signature and broadcast, with the fake clock. */
function fakeSigner(
  clock: { t: number },
  s: GemelStatus,
  holdings = HOLD,
  pending: Record<ChainKey, number> = { base: 19, unichain: 14 },
  receipt: (i: number) => Receipt = () => 'placed',
) {
  const signed: Signed[] = [];
  const broadcasts: { chain: ChainKey; nonce: number; atMs: number; hash: Hex }[] = [];
  const raws = new Map<Hex, Signed>();
  /** Errors the next broadcasts throw instead of being accepted, in order. */
  const refusals: Error[] = [];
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
      const refusal = refusals.shift();
      if (refusal) throw refusal;
      const hash = keccak256(raw);
      broadcasts.push({ chain, nonce: raws.get(raw)?.nonce ?? -1, atMs: clock.t, hash });
      await Promise.resolve();
      return hash;
    },
    placedBy: async (chain, txHash, sentAtMs) => {
      const how = receipt(broadcasts.findIndex((b) => b.hash === txHash));
      if (how === 'hang') return new Promise<never>(() => {});
      if (how === 'slow') await new Promise((r) => setTimeout(r, 20));
      if (how === 'revert') {
        const e = new Error(`swap on ${chain} reverted: ${txHash}`);
        e.name = 'SwapReverted';
        throw e;
      }
      return {
        chain,
        orderId: ++ids[chain],
        txHash,
        blockNumber: 1n,
        originTsMs: sentAtMs + 200,
        resolutionMs: chain === 'base' ? 200 : 1000,
        sentAtMs,
      };
    },
    // A lagging endpoint: the pending count never moves on its own.
    pendingNonce: async (chain) => {
      await new Promise((r) => setTimeout(r, 1));
      return pending[chain];
    },
    holdings: async (chain) => holdings[chain],
    status: async () => s,
    inventoryMoves: async () => [],
    latestNonce: async (chain) => pending[chain],
    txSeen: async () => true,
  } as DemoSigner;
  return { signer, signed, broadcasts, refusals };
}

/** A JSON-RPC refusal as viem raises it: the node answered with an error object. */
const rpcRefusal = (message: string) => Object.assign(new Error(message), { name: 'RpcRequestError', code: -32000 });
/** No answer at all: viem's request timeout. */
const noAnswer = () => Object.assign(new Error('The request took too long to respond.'), { name: 'TimeoutError' });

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

function deps(
  over: {
    status?: GemelStatus;
    holdings?: Record<ChainKey, Holdings>;
    env?: Record<string, string>;
    startMs?: number;
    receipt?: (i: number) => Receipt;
    moveGate?: MoveGate;
    stale?: boolean;
  } = {},
) {
  const s = over.status ?? status();
  const holdings = over.holdings ?? HOLD;
  const clock = { t: over.startMs ?? Date.UTC(2026, 11, 4, 12, 0, 0, 300) };
  const fake = fakeSigner(clock, s, holdings, undefined, over.receipt);
  const config = demoConfig(over.env ?? {});
  const keeper = new NonceKeeper((c) => fake.signer.pendingNonce(c), { now: () => clock.t, probe: fake.signer });
  const logs: string[] = [];
  const timeouts: number[] = [];
  const d: DemoDeps = {
    config,
    limiter: new Limiter(config),
    configured: () => true,
    signer: () => fake.signer,
    nonces: () => keeper,
    inFlight: new InFlight(() => clock.t),
    guardInput: async (): Promise<GuardInput> => ({
      status: s,
      stale: over.stale ?? false,
      asOfMs: clock.t - 400,
      holdings,
      rcFloorWei: config.rcFloorWei,
      ...(over.moveGate ? { moveGate: over.moveGate } : {}),
    }),
    lastMove: async () => MOVE,
    control: () =>
      controlAvailability(undefined, () => {
        throw new Error('control pools: not deployed');
      }),
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    // Real time, but never more than 50 ms: a receipt that hangs is given up quickly.
    timeout: (ms) => {
      timeouts.push(ms);
      return new Promise((r) => setTimeout(r, Math.min(ms, 50)));
    },
    spent: () => {},
    log: (l) => logs.push(l),
  };
  return { d, fake, clock, logs, keeper, timeouts };
}

describe('limits', () => {
  it('limits_perIpPerMinute', () => {
    const l = new Limiter({ perMinute: 6, perDay: 30, perDayOrders: 20, dailyCap: 60 });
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
    const l = new Limiter({ perMinute: 6, perDay: 3, perDayOrders: 20, dailyCap: 60 });
    const t0 = Date.UTC(2026, 11, 4, 23, 0, 0);
    for (let i = 0; i < 3; i++) l.commit('ip', t0 + i * 61_000, 1);
    const r = l.check('ip', t0 + 10 * 60_000, 1);
    expect(r).toMatchObject({ ok: false, reason: 'ip-day' });
    if (!r.ok) expect(r.retryAfterSec).toBe(50 * 60);
    expect(l.check('ip', Date.UTC(2026, 11, 5, 0, 0, 1), 1)).toEqual({ ok: true });
  });

  it('limits_dailyCapCountsBurstAsTen', () => {
    const l = new Limiter({ perMinute: 6, perDay: 30, perDayOrders: 20, dailyCap: 60 });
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

  it('limits_perIpOrderBudget', () => {
    const l = new Limiter({ perMinute: 6, perDay: 30, perDayOrders: 20, dailyCap: 60 });
    const t0 = Date.UTC(2026, 11, 4, 12, 0, 0);
    for (let i = 0; i < 2; i++) {
      expect(l.check('7.7.7.7', t0 + i, 10)).toEqual({ ok: true });
      l.commit('7.7.7.7', t0 + i, 10);
    }
    // Two bursts are this address's 20 orders: a third, or even one more swap, waits for the next UTC day.
    const third = l.check('7.7.7.7', t0 + 10, 10);
    expect(third).toMatchObject({ ok: false, reason: 'ip-orders' });
    if (!third.ok) expect(third.retryAfterSec).toBe(12 * 3600);
    expect(l.check('7.7.7.7', t0 + 10, 1)).toMatchObject({ ok: false, reason: 'ip-orders' });
    expect(l.check('8.8.8.8', t0 + 10, 10)).toEqual({ ok: true });
    expect(l.check('7.7.7.7', Date.UTC(2026, 11, 5, 0, 0, 1), 10)).toEqual({ ok: true });
    // A click that sent nothing gives its orders back.
    l.refund('7.7.7.7', t0 + 20, 10);
    expect(l.check('7.7.7.7', t0 + 20, 10)).toEqual({ ok: true });
    expect(l.ordersToday(t0 + 20)).toBe(10);
  });

  it('limits_ipv6KeyedBy64', () => {
    expect(visitorKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(visitorKey('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(visitorKey('[2001:db8:1:2::9]')).toBe('2001:db8:1:2::/64');
    expect(visitorKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(visitorKey('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(visitorKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(visitorKey(' 1.2.3.4 ')).toBe('1.2.3.4');
    expect(visitorKey('unknown')).toBe('unknown');
    // Every address in one /64 shares the visitor's limits.
    const l = new Limiter({ perMinute: 6, perDay: 30, perDayOrders: 20, dailyCap: 60 });
    for (let i = 0; i < 6; i++) l.commit(`2001:db8:1:2::${i + 1}`, 1_000 + i, 1);
    expect(l.check('2001:db8:1:2:ffff::7', 2_000, 1)).toMatchObject({ ok: false, reason: 'ip-minute' });
    expect(l.check('2001:db8:1:3::7', 2_000, 1)).toEqual({ ok: true });
  });

  it('limits_clientIp', () => {
    expect(clientIp(new Headers({ 'x-real-ip': '9.9.9.9', 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }))).toBe('9.9.9.9');
    expect(clientIp(new Headers({ 'x-forwarded-for': ' 1.1.1.1 , 2.2.2.2' }))).toBe('1.1.1.1');
    expect(clientIp(new Headers())).toBe('unknown');
  });

  it('limits_configFromEnv', () => {
    const c = demoConfig({ DEMO_DAILY_CAP: '60', DEMO_IP_PER_MIN: '6', DEMO_IP_PER_DAY: '30', DEMO_RC_FLOOR_LREACT: '3', DEMO_DRAIN_MAX_USDC: '6' });
    expect(c).toEqual({ perMinute: 6, perDay: 30, perDayOrders: 20, dailyCap: 60, rcFloorWei: 3n * E18, drainMaxUsdc: 6_000_000n });
    expect(demoConfig({ DEMO_IP_ORDERS_PER_DAY: '12' }).perDayOrders).toBe(12);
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
      return { status: s, stale, asOfMs: 0, holdings, rcFloorWei: 3n * E18 };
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

  it('nonce_unsentRollsBackToLowest', async () => {
    const keeper = new NonceKeeper(async () => 10);
    for (const n of [10, 11, 12]) keeper.sent('base', n, H(n));
    expect(await keeper.withNonce('base', async (n) => n)).toBe(13);
    // A refused 11 moves the count back to 11, not to the endpoint's 10 and not past 11.
    keeper.unsent('base', 11);
    expect(await keeper.withNonce('base', async (n) => n)).toBe(11);
    // A nonce above the count changes nothing; the lowest refused one wins.
    keeper.unsent('base', 14);
    keeper.unsent('base', 12);
    expect(await keeper.withNonce('base', async (n) => n)).toBe(11);
    // Filling the gap moves the count past every nonce still outstanding.
    keeper.sent('base', 11, H(111));
    expect(await keeper.withNonce('base', async (n) => n)).toBe(13);
    // The endpoint's count still wins once it is higher.
    const ahead = new NonceKeeper(async () => 20);
    ahead.sent('base', 10, H(10));
    ahead.unsent('base', 10);
    expect(await ahead.withNonce('base', async (n) => n)).toBe(20);
  });

  it('nonce_droppedRecoveredOnlyWhenUnseen', async () => {
    let t = 1_000_000;
    let latest = 19;
    const known = new Set<string>([H(19), H(20)]);
    const keeper = new NonceKeeper(async () => 19, {
      now: () => t,
      probe: { latestNonce: async () => latest, txSeen: async (_c, h) => known.has(h) },
    });
    keeper.sent('base', 19, H(19));
    keeper.sent('base', 20, H(20));
    expect(await keeper.withNonce('base', async (n) => n)).toBe(21);
    // Stuck for over 20 s, but the endpoints still know 19: it may land, so it is never signed over.
    t += 21_000;
    expect(await keeper.withNonce('base', async (n) => n)).toBe(21);
    // Under 20 s since the mined count last moved: not yet, even though 20 is gone.
    latest = 20;
    known.delete(H(20));
    t += 1_000;
    expect(await keeper.withNonce('base', async (n) => n)).toBe(21);
    // Stuck at 20 for over 20 s and unknown to both endpoints: dropped, and 20 is handed back once.
    t += 21_000;
    expect(await keeper.withNonce('base', async (n) => n)).toBe(20);
    keeper.sent('base', 20, H(220));
    expect(await keeper.withNonce('base', async (n) => n)).toBe(21);
  });

  it('nonce_lateReceiptKeepsNonce', async () => {
    // The first send's receipt never comes: the click answers with its hash, and its nonce is not handed out again.
    const { d, fake } = deps({ receipt: (i) => (i === 0 ? 'hang' : 'placed') });
    const first = await handleDemo('swap-base', '1.1.1.1', d);
    expect(first.status).toBe(200);
    const body = (await first.json()) as DemoResultDTO;
    expect(body.orders).toHaveLength(0);
    expect(body.pending).toEqual([{ chain: 'base', txHash: fake.broadcasts[0].hash }]);
    const second = await handleDemo('swap-base', '2.2.2.2', d);
    expect(second.status).toBe(200);
    // The endpoint still reports 19 as the next nonce (it lags), but 19 is the first click's and may still land.
    expect(fake.broadcasts.map((b) => b.nonce)).toEqual([19, 20]);
  });

  it('nonce_refusedBroadcastHandsBack', async () => {
    const { d, fake } = deps();
    fake.refusals.push(rpcRefusal('insufficient funds for gas * price + value'));
    const res = await handleDemo('swap-base', '1.1.1.1', d);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'send-failed', refused: true });
    // Nothing was accepted: refunded, and the refused nonce is used again.
    expect(d.limiter.ordersToday(d.now())).toBe(0);
    expect((await handleDemo('swap-base', '1.1.1.1', d)).status).toBe(200);
    expect(fake.broadcasts.map((b) => b.nonce)).toEqual([19]);
  });

  it('nonce_refusedForItsNonceRetriesOnce', async () => {
    const { d, fake } = deps();
    fake.refusals.push(rpcRefusal('replacement transaction underpriced'));
    const res = await handleDemo('swap-base', '1.1.1.1', d);
    expect(res.status).toBe(200);
    expect(fake.signed.map((x) => x.nonce)).toEqual([19, 20]);
    expect(fake.broadcasts.map((b) => b.nonce)).toEqual([20]);
  });

  it('nonce_unansweredBroadcastKeepsNonce', async () => {
    const { d, fake } = deps();
    fake.refusals.push(noAnswer());
    const res = await handleDemo('swap-base', '1.1.1.1', d);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toEqual({ error: 'send-unknown', chain: 'base', txHash: keccak256(toHex(`base:19:sell:${SELL_IN}`)) });
    // No broadcast was accepted, so the click is refunded; but 19 may have landed, so the next click signs 20.
    expect(d.limiter.ordersToday(d.now())).toBe(0);
    expect((await handleDemo('swap-base', '1.1.1.1', d)).status).toBe(200);
    expect(fake.broadcasts.map((b) => b.nonce)).toEqual([20]);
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

describe('deadline', () => {
  it('deadline_pendingOrderAnswers200WithItsHash', async () => {
    const { d, fake, timeouts } = deps({ receipt: () => 'hang' });
    const t0 = Date.now();
    const res = await handleDemo('swap-unichain', '1.1.1.1', d);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DemoResultDTO;
    expect(body).toMatchObject({ action: 'swap-unichain', orders: [], pending: [{ chain: 'unichain', txHash: fake.broadcasts[0].hash }] });
    expect(body.note).toMatch(/explorer/);
    // The receipt is waited for no longer than the request's budget.
    expect(Math.max(...timeouts.filter((ms) => ms !== 8_000))).toBeLessThanOrEqual(18_000);
  });

  it('deadline_budgetLessLockWait', async () => {
    const { d, clock, timeouts } = deps();
    const realGuard = d.guardInput;
    // Five seconds pass before the click gets to send (reads, the signer lock): the receipt gets the rest.
    d.guardInput = async (c) => {
      clock.t += 5_000;
      return realGuard(c);
    };
    expect((await handleDemo('swap-base', '1.1.1.1', d)).status).toBe(200);
    // Reads before the send keep 4 s back (quote, fresh balances: 9 s); signing and the receipt get the rest (13 s).
    expect(timeouts.filter((ms) => ms !== 8_000)).toEqual([9_000, 9_000, 13_000, 13_000]);
  });

  it('deadline_revertAnswers502WithItsHash', async () => {
    const { d, fake } = deps({ receipt: () => 'revert' });
    const res = await handleDemo('swap-base', '1.1.1.1', d);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'send-failed', chain: 'base', txHash: fake.broadcasts[0].hash });
  });

  it('burst_returnsEveryBroadcastOrder', async () => {
    // Of the ten, one never gets a receipt and one reverts; the other eight are placed.
    const { d, fake } = deps({ receipt: (i) => (i === 2 ? 'hang' : i === 7 ? 'revert' : 'placed') });
    const res = await handleDemo('burst', '1.1.1.1', d);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DemoResultDTO;
    expect(body.orders).toHaveLength(8);
    expect(body.pending).toEqual([{ chain: fake.broadcasts[2].chain, txHash: fake.broadcasts[2].hash }]);
    expect(body.failed).toEqual([{ chain: fake.broadcasts[7].chain, txHash: fake.broadcasts[7].hash }]);
    const returned = new Set([...body.orders.map((o) => o.txHash), ...body.pending!.map((t) => t.txHash), ...body.failed!.map((t) => t.txHash)]);
    expect(returned).toEqual(new Set(fake.broadcasts.map((b) => b.hash)));
    expect(body.note).toMatch(/1 had no receipt/);
    expect(body.note).toMatch(/1 confirmed without placing an order/);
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

  it('drain_heldBackByTheMoveSlot', async () => {
    const s = withCustody(3_500_000_000_000_000n, 8_947_886_616_723_725n);
    const rich = { ...HOLD, base: { ...HOLD.base, usdc: 10_000_000n } };
    const inFlight: MoveGate = { phase: 2, id: 9n, from: 1, to: 0, amount: 2n * 10n ** 15n, readyBlock: 0n, lasnaBlock: 9_900_000n };
    const busy = deps({ status: s, holdings: rich, moveGate: inFlight });
    const res = await handleDemo('drain-base', '1.1.1.1', busy.d);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: 'drain-gated',
      gate: { kind: 'move-in-flight', moveId: '9', fromChain: 'unichain', toChain: 'base', amount: '2000000000000000' },
    });
    expect(busy.fake.signed).toHaveLength(0);
    expect((await demoButtons(busy.d)).buttons['drain-base']).toMatchObject({ ok: true, gated: 'move-in-flight' });

    const pausedGate: MoveGate = { phase: 0, id: 9n, from: 1, to: 0, amount: 0n, readyBlock: 9_900_050n, lasnaBlock: 9_900_000n };
    const paused = deps({ status: s, holdings: rich, moveGate: pausedGate });
    expect(await (await handleDemo('drain-base', '1.1.1.1', paused.d)).json()).toMatchObject({
      error: 'drain-gated',
      gate: { kind: 'paused', untilLasnaBlock: '9900050', lasnaBlock: '9900000' },
    });

    // An idle slot holds nothing back: the buy goes out, and its note hedges on a deposit waiting to land.
    const idle = deps({ status: s, holdings: rich, moveGate: { ...pausedGate, readyBlock: 9_899_000n } });
    const sent = await handleDemo('drain-base', '1.1.1.1', idle.d);
    expect(sent.status).toBe(200);
    expect(((await sent.json()) as DemoResultDTO).note).toMatch(/deposit that is waiting to land/);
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

  it('control_runsThroughTheDemoSendPath', async () => {
    const { d, fake } = deps();
    const port = fakePort();
    d.control = () => ({ ok: true, port: port.port });
    const res = await handleDemo('control', '1.1.1.1', d);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DemoResultDTO;
    // Nonces come from the keeper: the swap takes Base's 19, the arbitrage step Base's 20 and Unichain's 14.
    expect(port.log).toEqual(['swap:base:19', 'arb:20:14']);
    expect(fake.broadcasts.map((b) => b.chain)).toEqual(['base', 'unichain', 'base']);
    expect(body.control).toEqual({
      swapTx: fake.broadcasts[0].hash,
      gapBpsBefore: 120.5,
      gapBpsAfter: 3.25,
      arbTxs: [
        { chain: 'unichain', txHash: fake.broadcasts[1].hash },
        { chain: 'base', txHash: fake.broadcasts[2].hash },
      ],
      lpLossQuote: '1234',
    });
  });
});

/** A plain-pool port that signs recognisable transactions and records the nonces it was handed. */
function fakePort(over: Partial<ControlPort> = {}) {
  const log: string[] = [];
  const gaps = [120.5, 3.25];
  const port: ControlPort = {
    signSwap: async (chain, _side, _amountIn, nonce) => {
      log.push(`swap:${chain}:${nonce}`);
      return toHex(`plain-swap:${chain}:${nonce}`);
    },
    prices: async () => ({ gapBps: gaps.shift()! }),
    signArbStep: async (nonces) => {
      log.push(`arb:${nonces.base}:${nonces.unichain}`);
      return {
        legs: [
          { raw: toHex(`arb-buy:unichain:${nonces.unichain}`), spend: { chain: 'unichain', side: 'buy', amountIn: 150_000n } },
          { raw: toHex(`arb-sell:base:${nonces.base}`), spend: { chain: 'base', side: 'sell', amountIn: SELL_IN } },
        ],
        profitQuote: 1234n,
      };
    },
    confirmed: async () => true,
    ...over,
  };
  return { port, log };
}

describe('control wiring', () => {
  it('control_fundsAndServiceChecked', async () => {
    const poor = { ...HOLD, base: { ...HOLD.base, usdc: 300_000n } };
    const short = deps({ holdings: poor });
    const p1 = fakePort();
    short.d.control = () => ({ ok: true, port: p1.port });
    const refused = await handleDemo('control', '1.1.1.1', short.d);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: 'refused', reason: 'signer-funds' });
    const s = status();
    s.rc.debt = 1n;
    const indebted = deps({ status: s });
    const p2 = fakePort();
    indebted.d.control = () => ({ ok: true, port: p2.port });
    expect(await (await handleDemo('control', '1.1.1.1', indebted.d)).json()).toEqual({ error: 'refused', reason: 'rc-debt' });
    expect([...p1.log, ...p2.log]).toHaveLength(0);
    expect(short.fake.broadcasts).toHaveLength(0);
  });

  it('control_lateReceiptAnswersPending', async () => {
    const { d, fake } = deps();
    const p = fakePort({ confirmed: () => new Promise<boolean>(() => {}) });
    d.control = () => ({ ok: true, port: p.port });
    const body = (await (await handleDemo('control', '1.1.1.1', d)).json()) as DemoResultDTO;
    expect(body.pending).toEqual([{ chain: 'base', txHash: fake.broadcasts[0].hash }]);
    expect(p.log).toEqual(['swap:base:19']);
  });
});

describe('time limits', () => {
  it('deadline_noSigningWithUnder4sLeft', async () => {
    const { d, fake, clock } = deps();
    // The fresh balance read inside the lock takes until 3 s before the click's end: nothing is signed.
    const realHoldings = fake.signer.holdings;
    fake.signer.holdings = async (c) => {
      clock.t += 15_000;
      return realHoldings(c);
    };
    const res = await handleDemo('swap-base', '1.1.1.1', d);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect((await res.json()).error).toBe('busy');
    expect(fake.signed).toHaveLength(0);
    expect(d.limiter.ordersToday(d.now())).toBe(0);
  });

  it('deadline_lockWaitCappedByClickTime', async () => {
    const keeper = new NonceKeeper(async () => 0, { lockTimeoutMs: 8_000 });
    let release!: () => void;
    const held = keeper.withNonce('base', () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 5));
    // 4.1 s left: the wait gives up after 100 ms, leaving the 4 s a send needs, instead of after the lock's 8 s.
    const t0 = Date.now();
    await expect(keeper.withNonce('base', async (n) => n, { deadlineMs: Date.now() + 4_100 })).rejects.toBeInstanceOf(Busy);
    expect(Date.now() - t0).toBeLessThan(1_000);
    // Under 4 s left: refused at once, before waiting at all.
    await expect(keeper.withNonce('unichain', async (n) => n, { deadlineMs: Date.now() + 3_000 })).rejects.toBeInstanceOf(Busy);
    release();
    await held;
  });

  it('deadline_slowReadsBeforeTheSendAreCut', async () => {
    const { d, fake } = deps();
    // The quote never answers: the click is refused in time, nothing signed, nothing counted.
    fake.signer.quote = () => new Promise(() => {});
    const res = await handleDemo('swap-unichain', '1.1.1.1', d);
    expect(res.status).toBe(503);
    expect(fake.signed).toHaveLength(0);
    expect(d.limiter.ordersToday(d.now())).toBe(0);
  });

  it('deadline_lastMoveDoesNotHoldTheAnswer', async () => {
    const s = withCustody(5_335_000_000_000_000n, 7_112_886_616_723_725n);
    const { d } = deps({ status: s });
    d.lastMove = () => new Promise(() => {});
    const res = await handleDemo('drain-base', '1.1.1.1', d);
    expect(res.status).toBe(409);
    expect('lastMove' in (await res.json())).toBe(false);
  });

  it('inFlight_holdsTwoBlocksAfterReceipt', () => {
    let t = 0;
    const book = new InFlight(() => t);
    const h: Holdings = { eth: 1n, usdc: 1_000_000n, gEth: 0n };
    const id = book.add('base', 'buy', 200_000n);
    const uni = book.add('unichain', 'buy', 300_000n);
    expect(book.net('base', h).usdc).toBe(800_000n);
    book.done(id);
    book.done(uni);
    t += 399;
    expect(book.net('base', h).usdc).toBe(800_000n);
    t += 1;
    expect(book.net('base', h).usdc).toBe(1_000_000n);
    // Unichain's blocks are a second: two of them.
    expect(book.net('unichain', h).usdc).toBe(700_000n);
    t += 1_600;
    expect(book.net('unichain', h).usdc).toBe(1_000_000n);
  });
});

describe('demo handler', () => {
  it('demo_fundsCheckedInsideLock', async () => {
    // 0.6 USDC on Base and no gETH: each click alone may buy (0.5 USDC floor), but not two at once.
    const holdings = { ...HOLD, base: { ...HOLD.base, usdc: 600_000n, gEth: 0n } };
    const { d, fake } = deps({ holdings, receipt: () => 'slow' });
    const [a, b] = await Promise.all([handleDemo('swap-base', '1.1.1.1', d), handleDemo('swap-base', '2.2.2.2', d)]);
    expect([a.status, b.status].sort()).toEqual([200, 503]);
    const refused = a.status === 503 ? a : b;
    expect(await refused.json()).toEqual({ error: 'refused', reason: 'signer-funds' });
    expect(fake.broadcasts).toHaveLength(1);
    // The refused click sent nothing, so its order is given back.
    expect(d.limiter.ordersToday(d.now())).toBe(1);
  });

  it('demo_checksUnavailableNotStale', async () => {
    const { d } = deps();
    d.guardInput = async () => undefined;
    const body = await demoButtons(d);
    expect(body.checksUnavailable).toBe(true);
    expect(body.stale).toBe(false);
    expect(body.staleSinceMs).toBeUndefined();
    expect(body.buttons['swap-base']).toEqual({ ok: false, reason: 'stale' });
  });

  it('demo_staleChecksShownOnButtons', async () => {
    const { d, clock } = deps({ stale: true });
    const body: DemoStatusDTO = await demoButtons(d);
    expect(body.stale).toBe(true);
    expect(body.asOfMs).toBe(clock.t - 400);
    expect(body.staleSinceMs).toBe(clock.t - 400);
    expect(body.buttons['swap-base']).toEqual({ ok: false, reason: 'stale' });
    expect('ordersToday' in body.limits).toBe(false);
    const fresh = await demoButtons(deps().d);
    expect(fresh.stale).toBe(false);
  });

  it('demo_resultCarriesServerBudget', async () => {
    const { d } = deps();
    const body = (await (await handleDemo('swap-base', '1.1.1.1', d)).json()) as DemoResultDTO;
    expect(body.budget).toEqual({ ordersToday: 1, dailyCap: 60 });
  });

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
    // A server answering from recorded fixtures never signs, unless it is a hosted deployment (which ignores fixtures).
    expect(demoConfigured({ GEMEL_DEMO_KEY: '1'.repeat(64), GEMEL_FIXTURES: '1' })).toBe(false);
    expect(demoConfigured({ GEMEL_DEMO_KEY: '1'.repeat(64), GEMEL_FIXTURES: '1', VERCEL: '1' })).toBe(true);
  });

  it('demo_sendFailureSaysNothingOfTheKey', async () => {
    const { d, fake, logs } = deps();
    const secret = `0x${'9'.repeat(64)}`;
    fake.signer.broadcast = async () => {
      throw rpcRefusal(`rpc refused ${secret}\nmore detail`);
    };
    const res = await handleDemo('swap-base', '1.2.3.4', d);
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text.includes(secret.slice(2))).toBe(false);
    expect(logs.length).toBeGreaterThan(0);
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

  const staticDir = join(root, '.next', 'static');
  // Needs a production build (`next build`); without one there is nothing to scan.
  it.skipIf(!existsSync(staticDir))('demo_keyNeverInBuiltClientChunks', () => {
    const dir = staticDir;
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
