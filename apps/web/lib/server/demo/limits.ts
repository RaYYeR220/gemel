import type { DemoAction } from '@/lib/dto';

/** What the demo may spend, from the environment (defaults hold for an unset or malformed value). */
export interface DemoConfig {
  /** Clicks a minute per visitor (`DEMO_IP_PER_MIN`). */
  perMinute: number;
  /** Clicks a UTC day per visitor (`DEMO_IP_PER_DAY`). */
  perDay: number;
  /** Orders a UTC day per visitor (`DEMO_IP_ORDERS_PER_DAY`); a burst counts its ten. */
  perDayOrders: number;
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
    perDayOrders: whole(env.DEMO_IP_ORDERS_PER_DAY, 20),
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

export type LimitReason = 'ip-minute' | 'ip-day' | 'ip-orders' | 'daily-cap';
export type LimitResult = { ok: true } | { ok: false; retryAfterSec: number; reason: LimitReason };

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
  orders: number;
}

/**
 * Click and order limits for the demo signer. Per visitor (an IPv4 address, or an IPv6 /64): `perMinute` clicks in any
 * 60 s, `perDay` clicks and `perDayOrders` orders a UTC day. Across all visitors: `dailyCap` orders a UTC day. Held in
 * memory, so each server instance counts on its own. `check` never records anything; `commit` records an accepted
 * click. Neither awaits, so a check followed by a commit in the same tick cannot interleave with another request.
 */
export class Limiter {
  private readonly visitors = new Map<string, Visitor>();
  private global = { day: -1, orders: 0 };

  constructor(private readonly limits: Pick<DemoConfig, 'perMinute' | 'perDay' | 'perDayOrders' | 'dailyCap'>) {}

  check(ip: string, nowMs: number, orders: number): LimitResult {
    const v = this.visitor(ip, nowMs, false);
    if (v) {
      if (v.recent.length >= this.limits.perMinute) {
        return { ok: false, reason: 'ip-minute', retryAfterSec: Math.max(1, Math.ceil((v.recent[0] + MINUTE_MS - nowMs) / 1000)) };
      }
      if (v.clicks >= this.limits.perDay) return { ok: false, reason: 'ip-day', retryAfterSec: untilNextDaySec(nowMs) };
    }
    if ((v?.orders ?? 0) + orders > this.limits.perDayOrders) {
      return { ok: false, reason: 'ip-orders', retryAfterSec: untilNextDaySec(nowMs) };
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
    v.orders += orders;
    const day = utcDay(nowMs);
    if (this.global.day !== day) this.global = { day, orders: 0 };
    this.global.orders += orders;
  }

  /** A committed click that sent nothing (refused inside the signer lock): its orders are given back; the click stays. */
  refund(ip: string, nowMs: number, orders: number): void {
    const v = this.visitor(ip, nowMs, false);
    if (v) v.orders = Math.max(0, v.orders - orders);
    if (this.global.day === utcDay(nowMs)) this.global.orders = Math.max(0, this.global.orders - orders);
  }

  /** Orders committed so far this UTC day. */
  ordersToday(nowMs: number): number {
    return this.global.day === utcDay(nowMs) ? this.global.orders : 0;
  }

  /** The visitor's record brought up to `nowMs` (a new day, the minute window slid); created only when `create`. */
  private visitor(ip: string, nowMs: number, create: boolean): Visitor | undefined {
    const key = visitorKey(ip);
    let v = this.visitors.get(key);
    if (!v) {
      if (!create) return undefined;
      v = { recent: [], day: utcDay(nowMs), clicks: 0, orders: 0 };
    } else {
      this.visitors.delete(key);
    }
    // Re-inserted, so the map's order runs from the least to the most recently seen visitor.
    this.visitors.set(key, v);
    if (v.day !== utcDay(nowMs)) {
      v.day = utcDay(nowMs);
      v.clicks = 0;
      v.orders = 0;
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

/** The 8 groups of an IPv6 address, or undefined if it is not one. An embedded IPv4 tail fills the last two. */
function ipv6Groups(ip: string): number[] | undefined {
  let s = ip;
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const b = v4.slice(1).map(Number);
    if (b.some((x) => x > 255)) return undefined;
    s = `${s.slice(0, v4.index)}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return undefined;
  const part = (h: string) => (h === '' ? [] : h.split(':'));
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return undefined;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail];
  if (!groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return undefined;
  return groups.map((g) => parseInt(g, 16));
}

/**
 * Whom a limit counts: an IPv4 address as it is, an IPv6 address by its /64 (one subscriber's whole prefix), an
 * IPv4-mapped IPv6 address as its IPv4. Anything unparsed counts as itself.
 */
export function visitorKey(ip: string): string {
  const raw = ip.trim().replace(/^\[|\](:\d+)?$/g, '').replace(/%.*$/, '').toLowerCase();
  if (!raw.includes(':')) return raw.slice(0, 64);
  const g = ipv6Groups(raw);
  if (!g) return raw.slice(0, 64);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
}
