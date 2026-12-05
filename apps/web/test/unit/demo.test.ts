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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DemoResultDTO, DemoStatusDTO, DrainRefusalDTO } from '@/lib/dto';
import { readFixture } from '@/lib/server/gemel';
import {
  BROADCAST_CAP_MS,
  BUY_IN,
  handedOf,
  CONTROL_NOT_DEPLOYED,
  InFlight,
  SELL_IN,
  burstSchedule,
  chooseSide,
  controlAvailability,
  drainSizing,
} from '@/lib/server/demo/actions';
import { evaluateGuard, type GuardInput, type MoveGate } from '@/lib/server/demo/guard';
import { demoButtons, handleDemo, redact, type DemoDeps } from '@/lib/server/demo/handler';
import { Limiter, clientIp, demoConfig, visitorKey } from '@/lib/server/demo/limits';
import {
  BROADCAST_RPC_OPTS,
  Busy,
  COUNT_CAP_MS,
  COUNT_POLL_MS,
  DEMO_FEES,
  NonceKeeper,
  broadcastFailure,
  demoConfigured,
  type DemoSigner,
} from '@/lib/server/demo/signer';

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

/** How the fake chain answers the receipt wait for the `i`-th broadcast (0-based): placed by default. */
type Receipt = 'placed' | 'hang' | 'revert' | 'slow';

interface FakeOptions {
  receipt?: (i: number) => Receipt;
  /** Pending-count reads after a broadcast before the send endpoint counts it (default 1: the next read). */
  lag?: number;
}

/**
 * A demo signer that signs and sends nothing real. It records every signature and broadcast. Its send endpoint counts
 * pooled transactions from nonce 19 (Base) / 14 (Unichain), each from `lag` reads after its broadcast on; a dropped
 * transaction is never counted and never gets a receipt.
 */
function fakeSigner(now: () => number, s: GemelStatus, holdings = HOLD, o: FakeOptions = {}) {
  const signed: Signed[] = [];
  const broadcasts: { chain: ChainKey; nonce: number; atMs: number; hash: Hex }[] = [];
  const raws = new Map<Hex, Signed>();
  /** Errors the next broadcasts throw instead of being taken, in order. */
  const refusals: Error[] = [];
  const dropped = new Set<Hex>();
  let dropNext = 0;
  const start: Record<ChainKey, number> = { base: 19, unichain: 14 };
  const reads: Record<ChainKey, number> = { base: 0, unichain: 0 };
  /** Every pending-count read, in order. */
  const readLog: ChainKey[] = [];
  const pooled: { chain: ChainKey; nonce: number; visibleAt: number }[] = [];
  const lag = o.lag ?? 1;
  const receipt = o.receipt ?? (() => 'placed');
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
      const nonce = raws.get(raw)?.nonce ?? -1;
      broadcasts.push({ chain, nonce, atMs: now(), hash });
      if (dropNext > 0) {
        dropNext--;
        dropped.add(hash);
      } else {
        pooled.push({ chain, nonce, visibleAt: reads[chain] + lag });
      }
      await Promise.resolve();
      return hash;
    },
    placedBy: async (chain, txHash, sentAtMs) => {
      if (dropped.has(txHash)) return new Promise<never>(() => {});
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
    // The send endpoint's pending count: consecutive pooled nonces from the start, each once it is visible.
    pendingNonce: async (chain) => {
      await new Promise((r) => setTimeout(r, 1));
      reads[chain]++;
      readLog.push(chain);
      const visible = new Set(pooled.filter((x) => x.chain === chain && x.visibleAt <= reads[chain]).map((x) => x.nonce));
      let n = start[chain];
      while (visible.has(n)) n++;
      return n;
    },
    holdings: async (chain) => holdings[chain],
    status: async () => s,
    inventoryMoves: async () => [],
  } as DemoSigner;
  return {
    signer,
    signed,
    broadcasts,
    refusals,
    reads,
    readLog,
    /** The next `k` broadcasts are taken but dropped: never counted, never mined. */
    drop: (k = 1) => {
      dropNext += k;
    },
  };
}

/** A JSON-RPC refusal as viem raises it: the node answered with an error object. */
const rpcRefusal = (message: string) => Object.assign(new Error(message), { name: 'RpcRequestError', code: -32000 });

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
    lag?: number;
    moveGate?: MoveGate;
    stale?: boolean;
    /** Use the (faked) timers and `Date.now` for every wait, instead of the instant fake clock. */
    realTime?: boolean;
  } = {},
) {
  const s = over.status ?? status();
  const holdings = over.holdings ?? HOLD;
  const clock = { t: over.startMs ?? Date.UTC(2026, 11, 4, 12, 0, 0, 300) };
  const now = over.realTime ? () => Date.now() : () => clock.t;
  const fake = fakeSigner(now, s, holdings, { receipt: over.receipt, lag: over.lag });
  const config = demoConfig(over.env ?? {});
  const logs: string[] = [];
  const timeouts: number[] = [];
  const spentOn: ChainKey[] = [];
  const realWait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const sleep = over.realTime
    ? realWait
    : async (ms: number) => {
        clock.t += ms;
      };
  // Instant-clock runs: real time, but never more than 50 ms, so a wait that hangs is given up quickly.
  const timeout = over.realTime
    ? realWait
    : (ms: number) => {
        timeouts.push(ms);
        return new Promise<void>((r) => setTimeout(r, Math.min(ms, 50)));
      };
  const keeper = new NonceKeeper((c) => fake.signer.pendingNonce(c), { now, sleep, timeout });
  const d: DemoDeps = {
    config,
    limiter: new Limiter(config),
    configured: () => true,
    signer: () => fake.signer,
    nonces: () => keeper,
    inFlight: new InFlight(now),
    guardInput: async (): Promise<GuardInput> => ({
      status: s,
      stale: over.stale ?? false,
      asOfMs: now() - 400,
      holdings,
      rcFloorWei: config.rcFloorWei,
      ...(over.moveGate ? { moveGate: over.moveGate } : {}),
    }),
    lastMove: async () => MOVE,
    // The plain pools are deployed (contracts/deployments/control); the demo signer still has no path to send on them.
    control: () => controlAvailability(() => ({})),
    now,
    sleep,
    timeout,
    spent: (c) => spentOn.push(c),
    log: (l) => logs.push(l),
  };
  return { d, fake, clock, logs, keeper, timeouts, spentOn };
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
    // The send endpoint counts a broadcast only two reads later: the first click holds the lock until it does.
    const { d, fake } = deps({ lag: 2 });
    const [a, b] = await Promise.all([handleDemo('swap-base', '1.1.1.1', d), handleDemo('swap-base', '2.2.2.2', d)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(fake.broadcasts.map((x) => x.nonce)).toEqual([19, 20]);
    expect(new Set(fake.signed.map((x) => x.nonce)).size).toBe(2);
    const ra = (await a.json()) as DemoResultDTO;
    const rb = (await b.json()) as DemoResultDTO;
    expect(ra.orders[0].orderId).not.toBe(rb.orders[0].orderId);
  });

  it('nonce_droppedTxNonceReusedByNextClick', async () => {
    const { d, fake } = deps();
    fake.drop(1);
    const first = (await (await handleDemo('swap-base', '1.1.1.1', d)).json()) as DemoResultDTO;
    // Taken by the endpoint but never pooled: no receipt, and the count never moves past it.
    expect(first.orders).toHaveLength(0);
    expect(first.pending).toEqual([{ chain: 'base', txHash: fake.broadcasts[0].hash }]);
    expect((await handleDemo('swap-base', '2.2.2.2', d)).status).toBe(200);
    // The next click reads the count again: the dropped nonce is simply used again.
    expect(fake.broadcasts.map((x) => x.nonce)).toEqual([19, 19]);
  });

  it('nonce_pooledTxSkippedByNextClick', async () => {
    // The first click's receipt never comes, but its transaction is pooled: the next click reads 20.
    const { d, fake } = deps({ receipt: (i) => (i === 0 ? 'hang' : 'placed') });
    const first = (await (await handleDemo('swap-base', '1.1.1.1', d)).json()) as DemoResultDTO;
    expect(first.pending).toEqual([{ chain: 'base', txHash: fake.broadcasts[0].hash }]);
    expect((await handleDemo('swap-base', '2.2.2.2', d)).status).toBe(200);
    expect(fake.broadcasts.map((x) => x.nonce)).toEqual([19, 20]);
  });

  it('nonce_gatewayTimeoutIsUnknownAndNotRefunded', async () => {
    const { d, fake, spentOn } = deps();
    fake.refusals.push(Object.assign(new Error('HTTP request failed.'), { name: 'HttpRequestError', details: '504 Gateway Timeout', status: 504 }));
    const res = await handleDemo('swap-base', '1.1.1.1', d);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'send-unknown', chain: 'base', txHash: keccak256(toHex(`base:19:sell:${SELL_IN}`)) });
    // It may have landed: it counts as consumed, for the day's cap and this visitor's budget, and balances are re-read.
    expect(d.limiter.ordersToday(d.now())).toBe(1);
    expect(spentOn).toContain('base');
  });

  it('nonce_refusedOnlyForPrePoolErrors', async () => {
    const { d, fake } = deps();
    fake.refusals.push(rpcRefusal('insufficient funds for gas * price + value'));
    const res = await handleDemo('swap-base', '1.1.1.1', d);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'send-failed', refused: true });
    // Definitively refused: refunded, and the next click reads the same count.
    expect(d.limiter.ordersToday(d.now())).toBe(0);
    expect((await handleDemo('swap-base', '1.1.1.1', d)).status).toBe(200);
    expect(fake.broadcasts.map((x) => x.nonce)).toEqual([19]);
    expect(fake.signed.map((x) => x.nonce)).toEqual([19, 19]);
  });

  it('broadcast_classification', () => {
    const refused = [
      'insufficient funds for gas * price + value',
      'intrinsic gas too low',
      'max fee per gas less than block base fee: address 0x.., maxFeePerGas: 1 baseFee: 2',
      'fee cap less than block base fee',
      'exceeds block gas limit',
      'invalid sender',
      'nonce too low: next nonce 20, tx nonce 19',
      'replacement transaction underpriced',
    ];
    for (const m of refused) expect(broadcastFailure(new Error(m)), m).toBe('refused');
    // viem keeps the node's text in `details` and wraps it; the cause chain is searched.
    expect(broadcastFailure(new Error('Transaction failed', { cause: Object.assign(new Error('RPC error'), { details: 'nonce too low' }) }))).toBe('refused');
    expect(broadcastFailure(new Error('already known'))).toBe('accepted');
    const unknown = ['execution reverted', 'Internal JSON-RPC error.', 'HTTP request failed. 504 Gateway Timeout', 'The request took too long to respond.', 'transaction underpriced'];
    for (const m of unknown) expect(broadcastFailure(new Error(m)), m).toBe('unknown');
  });

  it('burst_holdsLockUntilCountedOrCap', async () => {
    let t = 0;
    const sleep = async (ms: number) => {
      t += ms;
    };
    // Counts all five on the third read after the broadcast: the lock is held through two polls, then let go.
    let reads = 0;
    let target = 0;
    const keeper = new NonceKeeper(
      async () => {
        reads++;
        return target && reads >= 4 ? target : 40;
      },
      { now: () => t, sleep, timeout: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))) },
    );
    const r = await keeper.withNonce('base', async (n) => {
      target = n + 5;
      return { value: 'sent', handed: 5 };
    });
    expect(r).toEqual({ value: 'sent', nonce: 40 });
    expect(t).toBe(2 * COUNT_POLL_MS);
    // Never counted: the lock is held for the 2.5 s cap, then let go, and the next click reads the count afresh.
    let t2 = 0;
    const stuck = new NonceKeeper(async () => 40, {
      now: () => t2,
      sleep: async (ms) => {
        t2 += ms;
      },
      timeout: (ms) => new Promise((res) => setTimeout(res, Math.min(ms, 20))),
    });
    await stuck.withNonce('base', async () => ({ value: 'sent', handed: 5 }));
    expect(t2).toBeGreaterThanOrEqual(COUNT_CAP_MS - COUNT_POLL_MS);
    expect(t2).toBeLessThanOrEqual(COUNT_CAP_MS);
    expect((await stuck.withNonce('base', async (n) => ({ value: n, handed: 0 }))).value).toBe(40);
  });

  it('nonce_waitsForHighestNotRefused', () => {
    expect(handedOf([{ kind: 'sent' }, { kind: 'sent' }])).toBe(2);
    // A refusal in the middle: the endpoint must still count up to the last one sent (it cannot, past the gap).
    expect(handedOf([{ kind: 'sent' }, { kind: 'refused' }, { kind: 'unknown' }])).toBe(3);
    expect(handedOf([{ kind: 'sent' }, { kind: 'refused' }, { kind: 'refused' }])).toBe(1);
    expect(handedOf([{ kind: 'refused' }])).toBe(0);
  });

  it('nonce_unreadCountIsBusyAndRefunded', async () => {
    const { d, fake } = deps();
    fake.signer.pendingNonce = async () => {
      throw new Error('HTTP request failed. 502 Bad Gateway');
    };
    const res = await handleDemo('swap-base', '1.1.1.1', d);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('busy');
    expect(fake.signed).toHaveLength(0);
    expect(d.limiter.ordersToday(d.now())).toBe(0);
  });

  it('burst_pollsBothChainsAtOnce', async () => {
    // Nothing is ever counted, so both endpoints are polled to the cap: their reads interleave, not one after the other.
    const { d, fake } = deps();
    fake.drop(10);
    expect((await handleDemo('burst', '1.1.1.1', d)).status).toBe(200);
    const polls = fake.readLog.slice(2);
    const lastUni = polls.lastIndexOf('unichain');
    const firstBase = polls.indexOf('base');
    expect(firstBase).toBeGreaterThanOrEqual(0);
    expect(firstBase).toBeLessThan(lastUni);
  });

  it('withNonce_busyWhenHeld', async () => {
    const keeper = new NonceKeeper(async () => 0, { lockTimeoutMs: 30 });
    let release!: () => void;
    const held = keeper.withNonce('unichain', () => new Promise<{ value: void; handed: number }>((r) => (release = () => r({ value: undefined, handed: 0 }))));
    await new Promise((r) => setTimeout(r, 5));
    const second = keeper.withNonce('unichain', async (n) => ({ value: n, handed: 0 }));
    await expect(second).rejects.toBeInstanceOf(Busy);
    // Another chain is not held up, and the queue moves on once the holder is done.
    expect((await keeper.withNonce('base', async (n) => ({ value: n, handed: 0 }))).value).toBe(0);
    release();
    await held;
    expect((await keeper.withNonce('unichain', async (n) => ({ value: n, handed: 0 }))).value).toBe(0);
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
  it('control_deployedButNoSendPath_stillDisabled', async () => {
    const { d, fake } = deps();
    const res = await handleDemo('control', '1.2.3.4', d);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; note: string };
    expect(body.error).toBe('not-deployed');
    expect(body.note).toBe(d.control().note);
    expect(body.note).not.toBe(CONTROL_NOT_DEPLOYED);
    expect(fake.signed).toHaveLength(0);
    expect(d.limiter.ordersToday(d.now())).toBe(0);
    expect((await demoButtons(d)).buttons.control).toEqual({ ok: false, reason: 'not-deployed', note: d.control().note });
    // With no control record the note says so; the real record now has the plain pools, and the button stays off.
    expect(controlAvailability(() => { throw new Error('no control record'); })).toEqual({ ok: false, note: CONTROL_NOT_DEPLOYED });
    expect(controlAvailability()).toEqual({ ok: false, note: 'plain pools are deployed; the demo does not drive them yet' });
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
    const held = keeper.withNonce('base', () => new Promise<{ value: void; handed: number }>((r) => (release = () => r({ value: undefined, handed: 0 }))));
    await new Promise((r) => setTimeout(r, 5));
    // 4.1 s left: the wait gives up after 100 ms, leaving the 4 s a send needs, instead of after the lock's 8 s.
    const t0 = Date.now();
    const quick = async (n: number) => ({ value: n, handed: 0 });
    await expect(keeper.withNonce('base', quick, { deadlineMs: Date.now() + 4_100 })).rejects.toBeInstanceOf(Busy);
    expect(Date.now() - t0).toBeLessThan(1_000);
    // Under 4 s left: refused at once, before waiting at all.
    await expect(keeper.withNonce('unichain', quick, { deadlineMs: Date.now() + 3_000 })).rejects.toBeInstanceOf(Busy);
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

  it('inFlight_holdsThreeSecondsAfterReceipt', () => {
    let t = 0;
    const book = new InFlight(() => t);
    const h: Holdings = { eth: 1n, usdc: 1_000_000n, gEth: 0n };
    const id = book.add('base', 'buy', 200_000n);
    const uni = book.add('unichain', 'buy', 300_000n);
    expect(book.net('base', h).usdc).toBe(800_000n);
    book.done(id);
    book.done(uni);
    // max(2 blocks, 3 s) on both chains: Base's 400 ms and Unichain's 2 s are both under 3 s.
    t += 2_999;
    expect(book.net('base', h).usdc).toBe(800_000n);
    expect(book.net('unichain', h).usdc).toBe(700_000n);
    t += 1;
    expect(book.net('base', h).usdc).toBe(1_000_000n);
    expect(book.net('unichain', h).usdc).toBe(1_000_000n);
  });

  describe('deadline_worstCaseUnder24s', () => {
    const START = Date.UTC(2026, 11, 4, 12, 0, 0, 300);
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(START);
    });
    afterEach(() => vi.useRealTimers());

    /** Runs the click on fake timers, jumping from one timer to the next, and returns its answer and wall time. */
    async function timed(run: () => Promise<Response>): Promise<{ res: Response; ms: number }> {
      const t0 = Date.now();
      let res: Response | undefined;
      let at = 0;
      // The answer's time is taken when it resolves, not when this loop next looks.
      void run().then((r) => {
        res = r;
        at = Date.now();
      });
      for (let i = 0; i < 20_000 && !res; i++) await vi.advanceTimersToNextTimerAsync();
      if (!res) throw new Error('the click never answered');
      return { res, ms: at - t0 };
    }

    const after = <T>(ms: number, f: () => Promise<T>) => new Promise<T>((r) => setTimeout(() => r(f()), ms));

    it('swap: slow reads just inside their caps, then a broadcast that never answers', async () => {
      const { d, fake } = deps({ realTime: true });
      const guard = d.guardInput;
      d.guardInput = (c) => after(7_900, () => guard(c));
      const quote = fake.signer.quote;
      fake.signer.quote = (i, x) => after(5_900, () => quote(i, x));
      fake.signer.broadcast = () => new Promise(() => {});
      const { res, ms } = await timed(() => handleDemo('swap-base', '1.1.1.1', d));
      expect(res.status).toBe(502);
      expect((await res.json()).error).toBe('send-unknown');
      // 7.9 + 5.9 s of reads, then the 8.5 s broadcast cap; the count poll and receipt wait are past the deadline.
      expect(ms).toBeGreaterThanOrEqual(13_800 + BROADCAST_CAP_MS);
      expect(ms).toBeLessThanOrEqual(24_000);
    });

    it('burst: reads up to its earlier cut, the schedule, then broadcasts that never answer', async () => {
      const { d, fake } = deps({ realTime: true });
      const guard = d.guardInput;
      d.guardInput = (c) => after(7_900, () => guard(c));
      const quote = fake.signer.quote;
      fake.signer.quote = (i, x) => after(4_300, () => quote(i, x));
      fake.signer.broadcast = () => new Promise(() => {});
      const { res, ms } = await timed(() => handleDemo('burst', '1.1.1.1', d));
      expect(res.status).toBe(200);
      const body = (await res.json()) as DemoResultDTO;
      expect(body.pending).toHaveLength(10);
      // Unanswered broadcasts may have landed: the burst's ten orders stay counted.
      expect(d.limiter.ordersToday(d.now())).toBe(10);
      expect(ms).toBeGreaterThanOrEqual(12_200 + BROADCAST_CAP_MS);
      expect(ms).toBeLessThanOrEqual(24_000);
    });

    it('swap: a broadcast the endpoint never counts and a receipt that never comes', async () => {
      const { d, fake } = deps({ realTime: true });
      const guard = d.guardInput;
      d.guardInput = (c) => after(7_900, () => guard(c));
      const quote = fake.signer.quote;
      fake.signer.quote = (i, x) => after(5_900, () => quote(i, x));
      fake.drop(1);
      const { res, ms } = await timed(() => handleDemo('swap-base', '1.1.1.1', d));
      expect(res.status).toBe(200);
      expect(((await res.json()) as DemoResultDTO).pending).toHaveLength(1);
      // The count poll (2.5 s) and the receipt wait both stop at the 18 s deadline.
      expect(ms).toBeGreaterThanOrEqual(17_900);
      expect(ms).toBeLessThanOrEqual(18_100);
    });

    it('swap: the signer lock held by another click', async () => {
      const { d, keeper } = deps({ realTime: true });
      void keeper.withNonce('base', () => new Promise<{ value: void; handed: number }>(() => {})).catch(() => undefined);
      const { res, ms } = await timed(() => handleDemo('swap-base', '1.1.1.1', d));
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe('busy');
      expect(ms).toBeGreaterThanOrEqual(8_000);
      expect(ms).toBeLessThanOrEqual(8_100);
      expect(d.limiter.ordersToday(d.now())).toBe(0);
    });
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

describe('demo signer edges', () => {
  // A well-known public test key (the first local dev-chain account): never a funded key.
  const TEST_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
  let calls: { url: string; method: string }[] = [];
  let answer: () => Response = () => new Response('upstream error', { status: 503 });

  beforeEach(() => {
    calls = [];
    vi.resetModules();
    vi.stubEnv('GEMEL_DEMO_KEY', TEST_KEY);
    vi.stubEnv('GEMEL_FIXTURES', '');
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
      calls.push({ url: String(url), method: body.method ?? '' });
      return answer();
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const fresh = async () => (await import('@/lib/server/demo/signer')).getDemoSigner();

  it('broadcast_sentOnceToOneEndpoint', async () => {
    // This fails if the broadcast transport ever retries, or is routed through fallback() to a second endpoint.
    expect(BROADCAST_RPC_OPTS.retryCount).toBe(0);
    const { sendRpcUrl } = await import('@gemel/sdk');
    for (const make of [
      () => new Response('upstream error', { status: 503 }),
      () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal error' } }),
    ]) {
      answer = make;
      calls = [];
      const signer = await fresh();
      await expect(signer.broadcast('base', '0xdeadbeef')).rejects.toBeTruthy();
      const sends = calls.filter((c) => c.method === 'eth_sendRawTransaction');
      expect(sends).toHaveLength(1);
      expect(new URL(sends[0].url).href).toBe(new URL(sendRpcUrl('base')).href);
      vi.resetModules();
    }
  });

  it('signer_pinnedFeesSignLocally', async () => {
    const { parseTransaction } = await import('viem');
    const signer = await fresh();
    const p = { chain: 'unichain' as const, side: 'sell' as const, amountIn: SELL_IN, minOut: 1n, deadline: 0 };
    const a = parseTransaction(await signer.signSwap(p, 7));
    await new Promise((r) => setTimeout(r, 1_100));
    const b = parseTransaction(await signer.signSwap(p, 7));
    // Signed without a single request, at the pinned fees: a second signature of nonce 7 can never outbid the first.
    expect(calls).toHaveLength(0);
    for (const tx of [a, b]) {
      expect(tx).toMatchObject({ nonce: 7, chainId: 1301, ...DEMO_FEES.unichain });
    }
    expect(DEMO_FEES.base.maxFeePerGas).toBeGreaterThan(5_000_000n * 10n);
    expect(DEMO_FEES.unichain.maxFeePerGas).toBeGreaterThan(500_000n * 10n);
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
