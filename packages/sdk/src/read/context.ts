import {
  decodeEventLog,
  numberToHex,
  pad,
  toEventSelector,
  type Abi,
  type Client,
  type Hex,
  type Log,
  type PublicClient,
} from 'viem';
import { gemelClearingAbi, gemelHookAbi } from '../abi/index.ts';
import { LOG_RANGE } from '../chains.ts';
import type { ChainKey } from '../results.ts';
import type { Deployment } from '../types.ts';

/** What every read needs: the deployment, one read client per chain, and how to wait out a lagging endpoint. */
export interface ReadContext {
  deployment: Deployment;
  clients: Record<ChainKey | 'lasna', PublicClient>;
  /** `eth_getLogs` window per chain (defaults to `LOG_RANGE`). */
  logRange?: Partial<Record<ChainKey | 'lasna', bigint>>;
  /**
   * Public endpoints balance across nodes that can trail by a block or two, so a log or block written moments ago
   * may not be served yet. Reads that must find something try again this many times, `delayMs` apart.
   */
  lag?: { attempts: number; delayMs: number };
  sleep?: (ms: number) => Promise<void>;
  /** Windows fetched at once by long scans. */
  concurrency?: number;
}

export const rangeOf = (ctx: ReadContext, chain: ChainKey | 'lasna'): bigint =>
  ctx.logRange?.[chain] ?? BigInt(LOG_RANGE[chain]);

export const sleepOf = (ctx: ReadContext) => ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

export const lagOf = (ctx: ReadContext) => ctx.lag ?? { attempts: 10, delayMs: 1000 };

/** Retries `read` while it returns undefined, to ride out an endpoint that has not caught up yet. */
export async function untilFound<T>(ctx: ReadContext, read: () => Promise<T | undefined>): Promise<T | undefined> {
  const { attempts, delayMs } = lagOf(ctx);
  for (let i = 0; ; i++) {
    const v = await read();
    if (v !== undefined || i + 1 >= attempts) return v;
    await sleepOf(ctx)(delayMs);
  }
}

export const CHAIN_KEYS: readonly ChainKey[] = ['base', 'unichain'];
export const chainOfIndex = (i: number): ChainKey => {
  if (i !== 0 && i !== 1) throw new Error(`unknown chain index ${i}`);
  return CHAIN_KEYS[i];
};

/** An indexed integer as a topic word. */
export const topicNum = (n: bigint | number): Hex => pad(numberToHex(BigInt(n)), { size: 32 });

export const hookEvent = (name: string): Hex => selectorOf(gemelHookAbi, name);
export const rcEvent = (name: string): Hex => selectorOf(gemelClearingAbi, name);

function selectorOf(abi: Abi, name: string): Hex {
  const item = abi.find((x) => x.type === 'event' && x.name === name);
  if (!item || item.type !== 'event') throw new Error(`no event ${name}`);
  return toEventSelector(item);
}

/** Callback kinds as `CallbackSent` carries them. */
export const KIND = { SETTLE: 1, PAY_LP: 2, TELEPORT_IN: 3, TELEPORT_OUT: 4, BRIDGE_OUT: 5, ABSORB: 6 } as const;

/** Hook order statuses. */
export const STATUS = { NONE: 0, PENDING: 1, FILLED: 2, REFUNDED: 3, RECLAIMED: 4 } as const;

/** Clearing contract order-book states. */
export const BOOK = { NONE: 0, OPEN: 1, RESTING: 2, SETTLING: 3, DONE: 4, REVERSED: 5 } as const;

export type Decoded = { eventName: string; args: Record<string, unknown> };

/** Decodes `log` against `abi`; undefined for an event the ABI does not know, so new events never break a read. */
export function decode(abi: Abi, log: Pick<Log, 'data' | 'topics'>): Decoded | undefined {
  try {
    const d = decodeEventLog({ abi, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true }) as {
      eventName?: string;
      args?: unknown;
    };
    if (!d.eventName) return undefined;
    return { eventName: d.eventName, args: (d.args ?? {}) as Record<string, unknown> };
  } catch {
    return undefined;
  }
}

export const sameAddress = (a: string | null | undefined, b: string) => !!a && a.toLowerCase() === b.toLowerCase();

/** Logs of `abi` from `address` named `name`, decoded. */
export function eventsIn(abi: Abi, address: string, name: string, logs: readonly Log[]): (Log & { decoded: Decoded })[] {
  const out: (Log & { decoded: Decoded })[] = [];
  for (const l of logs) {
    if (!sameAddress(l.address, address)) continue;
    const d = decode(abi, l);
    if (d && d.eventName === name) out.push({ ...l, decoded: d });
  }
  return out;
}

export const latestBlock = (c: Client): Promise<bigint> =>
  (c.request({ method: 'eth_blockNumber' }) as Promise<Hex>).then((h) => BigInt(h));
