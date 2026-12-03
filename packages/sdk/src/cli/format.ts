import { formatUnits, isAddress, parseUnits, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Q96, type ChainKey, type Gemel, type Instance, type Side } from '../index.ts';

/** Name of the one env var that carries the signing key. */
export const KEY_ENV = 'GEMEL_TRADER_KEY';

/** A failure with the exit code the CLI ends with and a message for the person at the terminal. */
export class CliError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message);
    this.name = 'CliError';
  }
}

export interface Ctx {
  env: Record<string, string | undefined>;
  out: (s: string) => void;
  /** A client for `instance`, signing with `account` when one is given. */
  gemel: (instance: Instance, account?: ReturnType<typeof privateKeyToAccount>) => Gemel;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const USDC_DECIMALS = 6;
export const GETH_DECIMALS = 18;

/** Decimals of what a side pays in: USDC for a buy, gETH for a sell. */
export const decimalsIn = (side: Side): number => (side === 'buy' ? USDC_DECIMALS : GETH_DECIMALS);
/** Decimals of what a side receives. */
export const decimalsOut = (side: Side): number => (side === 'buy' ? GETH_DECIMALS : USDC_DECIMALS);

export function parseSide(s: string | undefined): Side {
  if (s === 'buy' || s === 'sell') return s;
  throw new CliError(1, `side must be "buy" or "sell", got ${s === undefined ? 'nothing' : `"${s}"`}`);
}

export function parseChain(s: string | undefined): ChainKey {
  if (s === 'base' || s === 'unichain') return s;
  throw new CliError(1, `--chain must be "base" or "unichain"${s ? `, got "${s}"` : ''}`);
}

export function parseInstance(s: string | undefined): Instance {
  if (s === undefined) return 'main';
  if (s === 'main' || s === 'ab7') return s;
  throw new CliError(1, `--instance must be "main" or "ab7", got "${s}"`);
}

/** A human decimal ("0.2") into raw units at `decimals`. */
export function parseDecimal(text: string | undefined, decimals: number, what: string): bigint {
  if (text === undefined || !/^\d+(\.\d+)?$/.test(text)) throw new CliError(1, `${what} must be a positive decimal number, got ${text === undefined ? 'nothing' : `"${text}"`}`);
  const [, frac = ''] = text.split('.');
  if (frac.length > decimals) throw new CliError(1, `${what} "${text}" has more than ${decimals} decimal places`);
  const v = parseUnits(text, decimals);
  if (v === 0n) throw new CliError(1, `${what} must be above zero`);
  return v;
}

/** The amount a swap spends: USDC for a buy (6 dp), gETH for a sell (18 dp). */
export const parseAmount = (side: Side, text: string | undefined): bigint => parseDecimal(text, decimalsIn(side), 'amount');

export function parseAddress(text: string, what: string): Address {
  if (!isAddress(text)) throw new CliError(1, `${what} "${text}" is not an address`);
  return text;
}

/** Raw units as a trimmed decimal, at most `max` places. */
export function fmtUnits(v: bigint, decimals: number, max = decimals): string {
  const s = formatUnits(v < 0n ? -v : v, decimals);
  const [i, f = ''] = s.split('.');
  const frac = f.slice(0, max).replace(/0+$/, '');
  return `${v < 0n ? '-' : ''}${i}${frac ? `.${frac}` : ''}`;
}
export const fmtUsdc = (v: bigint): string => fmtUnits(v, USDC_DECIMALS, 6);
export const fmtGeth = (v: bigint): string => fmtUnits(v, GETH_DECIMALS, 8);
export const fmtOut = (side: Side, v: bigint): string => (side === 'buy' ? `${fmtGeth(v)} gETH` : `${fmtUsdc(v)} USDC`);

const group = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** A batch price (raw USDC per raw gETH × 2^96) as USDC per gETH, 2 dp, thousands separated. */
export function fmtPrice(priceX96: bigint): string {
  // USDC per gETH = priceX96 · 10^12 / 2^96; in cents, rounded half up.
  const cents = (priceX96 * 10n ** 14n + Q96 / 2n) / Q96;
  return `${group((cents / 100n).toString())}.${(cents % 100n).toString().padStart(2, '0')}`;
}

export const jsonSafe = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

export function takeKey(env: Ctx['env']) {
  const key = env[KEY_ENV];
  if (!key) throw new CliError(2, `set ${KEY_ENV} to sign`);
  const hex = key.startsWith('0x') ? key : `0x${key}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new CliError(2, `${KEY_ENV} is not a 32-byte hex private key`);
  return privateKeyToAccount(hex as `0x${string}`);
}
