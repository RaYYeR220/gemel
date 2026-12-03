import type { DemoAction } from '@/lib/dto';

/** What the demo may spend, from the environment (defaults hold for an unset or malformed value). */
export interface DemoConfig {
  /** Clicks a minute per visitor (`DEMO_IP_PER_MIN`). */
  perMinute: number;
  /** Clicks a UTC day per visitor (`DEMO_IP_PER_DAY`). */
  perDay: number;
  /** Orders a UTC day across every visitor (`DEMO_DAILY_CAP`); a burst counts its ten. */
  dailyCap: number;
  /** The clearing contract's lREACT balance below which nothing is sent (`DEMO_RC_FLOOR_LREACT`), wei. */
  rcFloorWei: bigint;
  /** The most USDC one `drain-base` buy may take (`DEMO_DRAIN_MAX_USDC`), raw. */
  drainMaxUsdc: bigint;
}

type Env = Record<string, string | undefined>;

function whole(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^\d{1,9}$/.test(raw.trim())) return fallback;
  return Number(raw.trim());
}

/** A decimal amount (`"3"`, `"2.5"`) in raw units of `decimals`, or `fallback` when it does not parse. */
export function decimalUnits(raw: string | undefined, decimals: number, fallback: bigint): bigint {
  const m = raw === undefined ? null : new RegExp(`^(\\d{1,30})(?:\\.(\\d{1,${decimals}}))?$`).exec(raw.trim());
  if (!m) return fallback;
  return BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((m[2] ?? '').padEnd(decimals, '0') || '0');
}

export function demoConfig(env: Env = process.env): DemoConfig {
  return {
    perMinute: whole(env.DEMO_IP_PER_MIN, 6),
    perDay: whole(env.DEMO_IP_PER_DAY, 30),
    dailyCap: whole(env.DEMO_DAILY_CAP, 60),
    rcFloorWei: decimalUnits(env.DEMO_RC_FLOOR_LREACT, 18, 3n * 10n ** 18n),
    drainMaxUsdc: decimalUnits(env.DEMO_DRAIN_MAX_USDC, 6, 6_000_000n),
  };
}

/** Orders each button sends; the daily cap counts these. */
export const ORDERS_PER_ACTION: Record<DemoAction, number> = {
  'swap-base': 1,
  'swap-unichain': 1,
  burst: 10,
  'drain-base': 1,
  control: 1,
};

export type LimitResult = { ok: true } | { ok: false; retryAfterSec: number; reason: 'ip-minute' | 'ip-day' | 'daily-cap' };

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Visitors remembered at once; the quietest are forgotten first once there are more. */
const MAX_VISITORS = 10_000;

const utcDay = (ms: number) => Math.floor(ms / DAY_MS);
const untilNextDaySec = (ms: number) => Math.max(1, Math.ceil(((utcDay(ms) + 1) * DAY_MS - ms) / 1000));

interface Visitor {
  /** Click times within the last minute, oldest first. */
  recent: number[];
  day: number;
  clicks: number;
}

/**
 * Click and order limits for the demo signer. Per visitor: `perMinute` clicks in any 60 s and `perDay` clicks a UTC
 * day. Across all visitors: `dailyCap` orders a UTC day. Held in memory, so each server instance counts on its own.
 * `check` never records anything; `commit` records an accepted click. Neither awaits, so a check followed by a commit
 * in the same tick cannot interleave with another request.
 */
export class Limiter {
  private readonly visitors = new Map<string, Visitor>();
  private global = { day: -1, orders: 0 };

  constructor(private readonly limits: Pick<DemoConfig, 'perMinute' | 'perDay' | 'dailyCap'>) {}

  check(ip: string, nowMs: number, orders: number): LimitResult {
    const v = this.visitor(ip, nowMs, false);
    if (v) {
      if (v.recent.length >= this.limits.perMinute) {
        return { ok: false, reason: 'ip-minute', retryAfterSec: Math.max(1, Math.ceil((v.recent[0] + MINUTE_MS - nowMs) / 1000)) };
      }
      if (v.clicks >= this.limits.perDay) return { ok: false, reason: 'ip-day', retryAfterSec: untilNextDaySec(nowMs) };
    }
    if (this.ordersToday(nowMs) + orders > this.limits.dailyCap) {
      return { ok: false, reason: 'daily-cap', retryAfterSec: untilNextDaySec(nowMs) };
    }
    return { ok: true };
  }

  commit(ip: string, nowMs: number, orders: number): void {
    const v = this.visitor(ip, nowMs, true)!;
    v.recent.push(nowMs);
    v.clicks++;
    const day = utcDay(nowMs);
    if (this.global.day !== day) this.global = { day, orders: 0 };
    this.global.orders += orders;
  }

  /** Orders committed so far this UTC day. */
  ordersToday(nowMs: number): number {
    return this.global.day === utcDay(nowMs) ? this.global.orders : 0;
  }

  /** The visitor's record brought up to `nowMs` (a new day, the minute window slid); created only when `create`. */
  private visitor(ip: string, nowMs: number, create: boolean): Visitor | undefined {
    let v = this.visitors.get(ip);
    if (!v) {
      if (!create) return undefined;
      v = { recent: [], day: utcDay(nowMs), clicks: 0 };
    } else {
      this.visitors.delete(ip);
    }
    // Re-inserted, so the map's order runs from the least to the most recently seen visitor.
    this.visitors.set(ip, v);
    if (v.day !== utcDay(nowMs)) {
      v.day = utcDay(nowMs);
      v.clicks = 0;
    }
    while (v.recent.length && v.recent[0] <= nowMs - MINUTE_MS) v.recent.shift();
    while (this.visitors.size > MAX_VISITORS) this.visitors.delete(this.visitors.keys().next().value as string);
    return v;
  }
}

/** The client's address: `x-real-ip` (set by the host), else the first `x-forwarded-for` entry. */
export function clientIp(headers: Headers): string {
  const real = headers.get('x-real-ip')?.trim();
  if (real) return real;
  const first = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return first || 'unknown';
}
