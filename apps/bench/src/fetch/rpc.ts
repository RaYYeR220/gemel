import type { RawLog } from './decode.ts';
import { hexToNum } from './decode.ts';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class RangeError_ extends Error {}

export async function rpcCall<T>(url: string, method: string, params: unknown[], tries = 5): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const j = (await res.json()) as { result?: T; error?: { message: string } };
      if (j.error) {
        if (method === 'eth_getLogs' && /range|limit|too many|exceed|more than/i.test(j.error.message)) {
          throw new RangeError_(j.error.message);
        }
        throw new Error(`${method}: ${j.error.message}`);
      }
      return j.result as T;
    } catch (e) {
      if (e instanceof RangeError_) throw e;
      last = e;
      await sleep(500 * 2 ** i);
    }
  }
  throw last;
}

export async function blockTsSec(url: string, n: number): Promise<number> {
  const b = await rpcCall<{ timestamp: string }>(url, 'eth_getBlockByNumber', ['0x' + n.toString(16), false]);
  return hexToNum(b.timestamp);
}

/** eth_getLogs over [from, to] in chunks of at most `cap` blocks; a chunk refused for range is halved and retried. Never returns a partial window. */
export async function getLogsChunked(
  url: string,
  filter: { address: string; topics: (string | null)[] },
  from: number,
  to: number,
  cap: number,
  paceMs = 250,
): Promise<RawLog[]> {
  const out: RawLog[] = [];
  let lo = from;
  let span = cap;
  while (lo <= to) {
    const hi = Math.min(lo + span - 1, to);
    try {
      const logs = await rpcCall<RawLog[]>(url, 'eth_getLogs', [
        { ...filter, fromBlock: '0x' + lo.toString(16), toBlock: '0x' + hi.toString(16) },
      ]);
      out.push(...logs);
      lo = hi + 1;
      await sleep(paceMs);
    } catch (e) {
      if (!(e instanceof RangeError_) || span <= 1) throw e;
      span = Math.max(1, Math.floor(span / 2));
      await sleep(paceMs * 2);
    }
  }
  return out;
}
