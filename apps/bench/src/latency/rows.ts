// One JSON line per order that reached an end: its schedule, what the RPC said, and its trace with bigints as strings.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ChainKey, Hex, OrderTrace, Side } from '@gemel/sdk';
import type { Phase } from './scenario.ts';

/** How an order ended: its trace's outcome, or why no order was placed. */
export type RowOutcome = OrderTrace['outcome'] | 'reverted' | 'send-failed' | 'sign-failed';

export interface OrderRow {
  key: string;
  phase: Phase;
  group?: string;
  chain: ChainKey;
  side: Side;
  amountIn: bigint;
  minOut?: bigint;
  nonce?: number;
  /** Local clock when the signed swap was handed to the RPC. */
  sentAtMs?: number;
  orderId?: bigint;
  originTx?: Hex;
  outcome: RowOutcome;
  trace?: OrderTrace;
  error?: string;
  /** A later line for the same key that replaces an earlier one (a re-trace of a pending or incomplete order). */
  retrace?: true;
}

const BIG_TRACE = ['orderId', 'amountIn', 'originBlock', 'amountOut'] as const;
const BIG_NESTED = { seen: ['lasnaBlock'], batch: ['batchId', 'lasnaBlock', 'priceX96'], settle: ['settleId', 'block'] } as const;

const toJson = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

function traceFrom(raw: Record<string, unknown>): OrderTrace {
  const t: Record<string, unknown> = { ...raw };
  for (const k of BIG_TRACE) t[k] = BigInt(raw[k] as string);
  for (const [part, keys] of Object.entries(BIG_NESTED)) {
    const sub = raw[part] as Record<string, unknown> | undefined;
    if (!sub) continue;
    const copy = { ...sub };
    for (const k of keys) copy[k] = BigInt(sub[k] as string);
    t[part] = copy;
  }
  return t as unknown as OrderTrace;
}

export const rowToLine = (row: OrderRow): string => JSON.stringify(row, toJson);

export function rowFromLine(line: string): OrderRow {
  const raw = JSON.parse(line) as Record<string, unknown>;
  const row = { ...raw } as unknown as OrderRow;
  row.amountIn = BigInt(raw.amountIn as string);
  if (raw.minOut !== undefined) row.minOut = BigInt(raw.minOut as string);
  if (raw.orderId !== undefined) row.orderId = BigInt(raw.orderId as string);
  if (raw.trace) row.trace = traceFrom(raw.trace as Record<string, unknown>);
  return row;
}

export function appendRow(path: string, row: OrderRow): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, rowToLine(row) + '\n');
}

/** Every row in the file, the last line for a key winning (re-traces replace what they re-traced). */
export function readRows(path: string): OrderRow[] {
  if (!existsSync(path)) return [];
  const byKey = new Map<string, OrderRow>();
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = rowFromLine(line);
    byKey.set(row.key, row);
  }
  return [...byKey.values()];
}
