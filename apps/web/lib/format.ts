import type { BatchDTO } from './dto.ts';

/** 2^96, the fixed-point base of every `priceX96`. */
const Q96 = 2n ** 96n;

const big = (v: string | bigint): bigint => (typeof v === 'bigint' ? v : BigInt(v));

const group = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** `raw / 10^decimals` rounded half-up to `dp` places, thousands grouped. Exact: no float on the way. */
function fixed(raw: bigint, decimals: number, dp: number): string {
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const scale = 10n ** BigInt(decimals);
  const unit = 10n ** BigInt(dp);
  const n = (abs * unit * 2n + scale) / (scale * 2n);
  const int = group((n / unit).toString());
  const frac = dp > 0 ? '.' + (n % unit).toString().padStart(dp, '0') : '';
  return (neg && n > 0n ? '-' : '') + int + frac;
}

/**
 * A token amount for reading: two decimals from 1 up, four significant digits below 1 (at least two decimals, no
 * trailing zeros past them), exactly "0" for zero.
 */
export function formatUnits(raw: string | bigint, decimals: number): string {
  const v = big(raw);
  if (v === 0n) return '0';
  const abs = v < 0n ? -v : v;
  const scale = 10n ** BigInt(decimals);
  if (abs >= scale) return fixed(v, decimals, 2);
  // Leading zeros after the point, then four significant digits.
  let lead = 0;
  for (let x = abs * 10n; x < scale; x *= 10n) lead++;
  const dp = Math.min(decimals, lead + 4);
  const s = fixed(v, decimals, dp);
  const [int, frac = ''] = s.split('.');
  const trimmed = frac.replace(/0+$/, '');
  return `${int}.${trimmed.length >= 2 ? trimmed : trimmed.padEnd(2, '0')}`;
}

/** gETH, lREACT and ETH amounts (18 decimals). */
export const formatUnits18 = (raw: string | bigint): string => formatUnits(raw, 18);

/** USDC amounts (6 decimals). */
export const formatUnits6 = (raw: string | bigint): string => formatUnits(raw, 6);

/**
 * A batch price as USDC per gETH: `priceX96` is raw USDC per raw gETH × 2^96, so USDC per gETH is
 * `priceX96 · 10^12 / 2^96`. Two decimals, thousands grouped.
 */
export function formatPriceX96(priceX96: string | bigint): string {
  const cents = (big(priceX96) * 10n ** 14n * 2n + Q96) / (Q96 * 2n);
  return `${group((cents / 100n).toString())}.${(cents % 100n).toString().padStart(2, '0')}`;
}

/** Durations: "840 ms" under a second, "1.24 s" from a second up. */
export const formatMs = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`);

/**
 * How much of a batch met the other side inside the batch (netted) and how much traded against the curve (AMM), both
 * in raw USDC. The curve's deltas are signed from the pool's side: a net buy takes gETH out (`ammBaseDelta < 0`) and
 * puts USDC in.
 */
export function splitVolume(b: BatchDTO): { nettedQuote: bigint; ammQuote: bigint } {
  const baseDelta = big(b.ammBaseDelta);
  const quoteDelta = big(b.ammQuoteDelta);
  if (baseDelta < 0n) return { ammQuote: quoteDelta, nettedQuote: big(b.buyQuoteIn) - quoteDelta };
  if (baseDelta > 0n) {
    return { ammQuote: -quoteDelta, nettedQuote: ((big(b.sellBaseIn) - baseDelta) * big(b.priceX96)) / Q96 };
  }
  return { ammQuote: 0n, nettedQuote: big(b.buyQuoteIn) };
}

/** `0xe0bd…220d`: enough of a hash or address to tell it apart; the link carries the whole thing. */
export const shortHex = (h: string): string => (h.length <= 12 ? h : `${h.slice(0, 6)}…${h.slice(-4)}`);

/** A clock time in the viewer's zone, to the second. */
export const formatClock = (ms: number): string =>
  new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

/** "4 s ago", "3 min ago", "2 h ago". */
export function formatAgo(ms: number, nowMs: number): string {
  const s = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}

/** A bps figure with two decimals. */
export const formatBps = (bps: number, dp = 2): string => bps.toFixed(dp);

export const CHAIN_NAME = { base: 'Base Sepolia', unichain: 'Unichain Sepolia', lasna: 'Reactive Lasna' } as const;
export const CHAIN_SHORT = { base: 'Base', unichain: 'Unichain', lasna: 'Lasna' } as const;
