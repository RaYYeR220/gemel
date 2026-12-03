import { numberToHex, type Client, type Hex } from 'viem';
import type { ChainKey } from '../results.ts';
import { blockTimeMs, type RawBlockTime } from '../write/swap.ts';

/**
 * Typical block interval per chain, in ms: Base Sepolia seals every 200 ms, Unichain Sepolia every second and Lasna
 * about every 1.09 s. Used only to size and place search windows, which always carry a margin; never for a time.
 */
export const BLOCK_MS: Record<ChainKey | 'lasna', number> = { base: 200, unichain: 1000, lasna: 1093 };

export interface RawBlock extends RawBlockTime {
  number: Hex;
}

export interface Waiting {
  /** How long a block may stay unserved before giving up (default 30 s). */
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The raw `eth_getBlockByNumber` result, which keeps Base's `timestampMs`. A balanced endpoint can answer from a node
 * that has not reached the block yet (null), so this asks again for a while.
 */
export async function fetchRawBlock(client: Client, block: bigint | 'latest', w: Waiting = {}): Promise<RawBlock> {
  const sleep = w.sleep ?? defaultSleep;
  const timeoutMs = w.timeoutMs ?? 30_000;
  const pollMs = w.pollMs ?? 500;
  const tag = block === 'latest' ? 'latest' : numberToHex(block);
  let waited = 0;
  for (;;) {
    const raw = (await client.request({ method: 'eth_getBlockByNumber', params: [tag, false] })) as RawBlock | null;
    if (raw) return raw;
    if (waited >= timeoutMs) throw new Error(`block ${tag} not served after ${timeoutMs} ms`);
    await sleep(pollMs);
    waited += pollMs;
  }
}

/**
 * A Base or Unichain block's time in ms: Base's `timestampMs` (resolution 200 ms), else whole seconds × 1000
 * (resolution 1000 ms). Reactive blocks have no such function: their clock trails the origin chains by a second or
 * two, so their timestamps never become a time here.
 */
export async function fetchBlockTime(
  client: Client,
  chain: ChainKey,
  block: bigint,
  w?: Waiting,
): Promise<{ tsMs: number; resolutionMs: 200 | 1000 }> {
  const raw = await fetchRawBlock(client, block, w);
  const t = blockTimeMs(raw);
  // Base Sepolia blocks always carry ms; a Base block without them would silently halve the resolution.
  if (chain === 'base' && t.resolutionMs !== 200) throw new Error(`base block ${block} has no timestampMs`);
  return { tsMs: t.ms, resolutionMs: t.resolutionMs };
}

/**
 * The block of `chain` sealed near unix second `tsSec`, estimated from `ref` (a block of that chain and its time)
 * and the chain's block interval. Only for placing a search window, which must carry its own margin.
 */
export function blockNear(chain: ChainKey | 'lasna', ref: { number: bigint; tsSec: number }, tsSec: number): bigint {
  const blocks = BigInt(Math.round(((tsSec - ref.tsSec) * 1000) / BLOCK_MS[chain]));
  const b = ref.number + blocks;
  return b < 0n ? 0n : b;
}

/** Blocks `chain` seals in `sec` seconds, rounded up. */
export const blocksIn = (chain: ChainKey | 'lasna', sec: number): bigint => BigInt(Math.ceil((sec * 1000) / BLOCK_MS[chain]));
