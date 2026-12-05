import { LimitExceededRpcError, createTransport, fallback, http, type Transport } from 'viem';
import { LOG_RANGE, RPC_DEFAULTS } from '../chains.ts';
import type { ChainKey } from '../results.ts';

type Net = ChainKey | 'lasna';

/** One public read endpoint and what it will answer. */
export interface ReadEndpoint {
  url: string;
  /** Widest `eth_getLogs` span it accepts. */
  logRange: number;
  /**
   * Set for a pruned node: it is asked for logs and numbered blocks only this many blocks behind the newest head seen,
   * and asked last for receipts (a pruned node answers an old receipt with null, not an error).
   */
  recentBlocks?: number;
  /** Methods never asked of it (an answer it gives differently, such as a Base block without `timestampMs`). */
  skip?: readonly string[];
  /** In place of HTTP to `url` (tests). */
  transport?: Transport;
}

export interface ReadTransportOptions {
  /** Per request, per endpoint (default 8 s). */
  timeoutMs?: number;
  /** Rounds over the endpoints after all of them failed with something worth retrying (default 4). */
  retryCount?: number;
  /** Base of the exponential wait between rounds (default 500 ms). */
  retryDelayMs?: number;
  /** An endpoint that answered "rate limited" is asked last for this long, doubling per strike up to `maxCooldownMs`. */
  cooldownMs?: number;
  maxCooldownMs?: number;
  /** When every endpoint able to answer is cooling down, the request waits for the first to come back, at most this long. */
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

// Measured 2026-12-05 from a residential IP:
// - Base Sepolia: Tenderly's public gateway serves full history with spans past 500k blocks, but its blocks carry no
//   `timestampMs` (so it is never asked for blocks); publicnode serves full history up to 50,000 blocks a call (and
//   answers 429 after ~3 s under load); sepolia.base.org caps getLogs at 200.
// - Unichain Sepolia: sepolia.unichain.org serves full history at 1,000 blocks a call but rate-limits an IP hard
//   (-32016); thirdweb caps at 1,000 and rate-limits too; publicnode takes 50,000-block spans but is pruned: state
//   ~10k blocks deep, logs inconsistently deep across its nodes, and old receipts come back null; drpc's free tier caps
//   at 100 blocks; onfinality/ankr/blockpi want keys.
/** Public read endpoints per chain, in the order they are asked. */
export const PUBLIC_READ_ENDPOINTS: Record<Net, ReadEndpoint[]> = {
  base: [
    { url: 'https://base-sepolia.gateway.tenderly.co', logRange: 50_000, skip: ['eth_getBlockByNumber', 'eth_getBlockByHash'] },
    { url: RPC_DEFAULTS.base, logRange: 50_000 },
    { url: RPC_DEFAULTS.baseSend, logRange: 200 },
  ],
  unichain: [
    { url: 'https://unichain-sepolia-rpc.publicnode.com', logRange: 50_000, recentBlocks: 8_000 },
    { url: RPC_DEFAULTS.unichain, logRange: 1_000 },
    { url: 'https://1301.rpc.thirdweb.com', logRange: 1_000 },
  ],
  lasna: [{ url: RPC_DEFAULTS.lasna, logRange: LOG_RANGE.lasna }],
};

/** The widest getLogs span any endpoint in `endpoints` accepts: the window to scan with. */
export const widestLogRange = (endpoints: readonly ReadEndpoint[]): bigint =>
  BigInt(Math.max(1, ...endpoints.map((e) => e.logRange)));

/** The origin of `url` only: never a key in a path, query or userinfo. */
export function urlOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '(bad url)';
  }
}

function errorText(e: unknown, depth = 0): string {
  if (!e || typeof e !== 'object' || depth > 5) return typeof e === 'string' ? e : '';
  const o = e as { message?: unknown; details?: unknown; shortMessage?: unknown; cause?: unknown };
  const parts = [o.message, o.details, o.shortMessage].filter((x): x is string => typeof x === 'string');
  if (o.cause) parts.push(errorText(o.cause, depth + 1));
  return parts.join(' | ');
}

const RATE_LIMIT_CODES = new Set([429, -32016, -32029, -32007]);

/** Whether a failure says the endpoint is throttling this caller. */
export function isRateLimitError(e: unknown): boolean {
  for (let x = e as { status?: unknown; code?: unknown; cause?: unknown } | undefined, d = 0; x && d < 6; x = x.cause as typeof x, d++) {
    if (x.status === 429) return true;
    if (typeof x.code === 'number' && RATE_LIMIT_CODES.has(x.code)) return true;
  }
  return /rate limit|too many requests|exceeded its request rate|request limit reached|cooling down/i.test(errorText(e));
}

const hexBlock = (v: unknown, head: bigint | undefined): bigint | undefined => {
  if (typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v)) return BigInt(v);
  if (v === 'latest' || v === 'pending' || v === 'safe' || v === 'finalized' || v === undefined) return head;
  return undefined;
};

/** Methods whose answer depends on a past block or transaction, as opposed to the current head. */
const BY_BLOCK_PARAM: Record<string, number> = { eth_getBlockByNumber: 0, eth_call: 1, eth_getBalance: 1, eth_getCode: 1, eth_getStorageAt: 2 };
const BY_HASH = new Set(['eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getBlockByHash']);

/**
 * Reads over several public endpoints of one chain. Each request goes through a viem `fallback` over the endpoints
 * able to answer it, in order: a getLogs span only to endpoints whose cap covers it, a pruned endpoint only for
 * recent blocks (and last for receipts). An endpoint that answered "rate limited" is asked last for a growing cooldown
 * (and when all of them are cooling, the request waits for the first to come back); when every endpoint failed, the
 * round is retried after an exponential wait (a provider's Retry-After is not obeyed). A getLogs span no endpoint can
 * take fails as a block-range error, so `getLogsChunked` halves it and reaches the narrower endpoints; so does a span
 * whose wide endpoints all failed, when halving can reach a narrower one.
 */
export function readTransport(endpoints: readonly ReadEndpoint[], o: ReadTransportOptions = {}): Transport {
  if (endpoints.length === 0) throw new Error('readTransport needs at least one endpoint');
  const now = o.now ?? Date.now;
  const cooldown = o.cooldownMs ?? 2_000;
  const maxCooldown = o.maxCooldownMs ?? 30_000;
  const timeout = o.timeoutMs ?? 8_000;
  const maxWait = o.maxWaitMs ?? 5_000;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const strikes = endpoints.map(() => ({ until: 0, n: 0 }));
  /** The newest head any answer through this transport has shown. */
  let head: bigint | undefined;

  const guarded: Transport[] = endpoints.map((e, i) => {
    const inner = e.transport ?? http(e.url, { timeout, retryCount: 0 });
    return ((args: Parameters<Transport>[0]) => {
      const t = inner({ ...args, retryCount: 0 });
      return {
        ...t,
        async request(req: { method: string; params?: unknown }, opts?: unknown) {
          const s = strikes[i];
          try {
            const r = await (t.request as (a: unknown, b?: unknown) => Promise<unknown>)(req, opts);
            s.n = 0;
            s.until = 0;
            return r;
          } catch (err) {
            if (!isRateLimitError(err)) throw err;
            s.n++;
            s.until = now() + Math.min(maxCooldown, cooldown * 2 ** (s.n - 1));
            // Retried by our own backoff; a provider's Retry-After (which can be a minute) is not obeyed.
            throw new LimitExceededRpcError(new Error(`${urlOrigin(e.url)} rate limited: ${errorText(err).split('\n')[0].slice(0, 160)}`));
          }
        },
      };
    }) as unknown as Transport;
  });

  const order = endpoints.map((_, i) => i);
  const full = order.filter((i) => endpoints[i].recentBlocks === undefined);
  const recent = order.filter((i) => endpoints[i].recentBlocks !== undefined);
  const covers = (i: number, block: bigint | undefined): boolean => {
    const r = endpoints[i].recentBlocks;
    if (r === undefined) return true;
    return block !== undefined && head !== undefined && block + BigInt(r) >= head;
  };

  type Instance = ReturnType<Transport>;
  return ((cfg: Parameters<Transport>[0]) => {
    const made = new Map<string, Instance>();
    const fallbackOf = (idx: number[]): Instance => {
      const k = idx.join(',');
      let t = made.get(k);
      if (!t) {
        t = fallback(
          idx.map((i) => guarded[i]),
          { retryCount: o.retryCount ?? 4, retryDelay: o.retryDelayMs ?? 500 },
        )({ ...cfg, retryCount: 0, timeout });
        made.set(k, t);
      }
      return t;
    };

    /** Asks `idx` (minus endpoints that skip `method`) through one fallback: cooling endpoints last, waiting if all are. */
    const send = async (idx: number[], method: string, params: unknown): Promise<unknown> => {
      const usable = idx.filter((i) => !endpoints[i].skip?.includes(method));
      if (usable.length === 0) throw new Error(`no endpoint serves ${method}`);
      const t = now();
      const ready = usable.filter((i) => strikes[i].until <= t);
      const cooling = usable.filter((i) => strikes[i].until > t).sort((a, b) => strikes[a].until - strikes[b].until);
      if (ready.length === 0) await sleep(Math.min(maxWait, strikes[cooling[0]].until - t));
      return fallbackOf([...ready, ...cooling]).request({ method, params } as never);
    };

    const getLogs = async (params: unknown): Promise<unknown> => {
      const f = (Array.isArray(params) ? params[0] : undefined) as { fromBlock?: unknown; toBlock?: unknown; blockHash?: unknown } | undefined;
      if (!f || f.blockHash !== undefined) return send([...full, ...recent], 'eth_getLogs', params);
      const from = hexBlock(f.fromBlock, head);
      const to = hexBlock(f.toBlock, head);
      const span = from !== undefined && to !== undefined && to >= from ? to - from + 1n : 1n;
      const serving = order.filter((i) => covers(i, from));
      const able = serving.filter((i) => BigInt(endpoints[i].logRange) >= span);
      const narrowest = serving.length ? Math.min(...serving.map((i) => endpoints[i].logRange)) : 0;
      if (able.length === 0) {
        const widest = serving.length ? Math.max(...serving.map((i) => endpoints[i].logRange)) : 0;
        throw new Error(`block range greater than ${widest} max: no endpoint serves ${span} blocks from ${from ?? '?'}`);
      }
      try {
        return await send(able, 'eth_getLogs', params);
      } catch (err) {
        // The wide-span endpoints are throttled or down: a narrower span reaches the others, if the halvings a scan
        // makes can get it down to their cap.
        const tightest = Math.min(...able.map((i) => endpoints[i].logRange));
        if (tightest > narrowest && span > BigInt(narrowest) && BigInt(narrowest) << 6n >= span) {
          throw new Error(`block range greater than ${narrowest} max: wide-span endpoints failed (${errorText(err).split('\n')[0].slice(0, 160)})`, { cause: err });
        }
        throw err;
      }
    };

    return createTransport({
      key: 'gemel-read',
      name: 'Gemel read',
      type: 'gemel-read',
      retryCount: 0,
      timeout,
      request: (async ({ method, params }: { method: string; params?: unknown }) => {
        let r: unknown;
        if (method === 'eth_getLogs') r = await getLogs(params);
        else if (BY_HASH.has(method)) r = await send([...full, ...recent], method, params);
        else if (method in BY_BLOCK_PARAM) {
          const p = Array.isArray(params) ? params[BY_BLOCK_PARAM[method]] : undefined;
          const block = hexBlock(p, head);
          const latest = p === undefined || p === 'latest' || p === 'pending';
          const idx = latest ? order : [...full, ...recent.filter((i) => covers(i, block))];
          r = await send(idx, method, params);
        } else r = await send(order, method, params);
        if (method === 'eth_blockNumber' && typeof r === 'string') {
          const b = BigInt(r);
          if (head === undefined || b > head) head = b;
        }
        return r;
      }) as never,
    });
  }) as unknown as Transport;
}

/** `readTransport` over the public endpoints of `net`, with an endpoint of one's own (`GEMEL_RPC_*`) asked first. */
export function publicReadTransport(net: Net, own?: string, o?: ReadTransportOptions): Transport {
  return readTransport(publicReadEndpoints(net, own), o);
}

export function publicReadEndpoints(net: Net, own?: string): ReadEndpoint[] {
  const list = PUBLIC_READ_ENDPOINTS[net];
  return own && !list.some((e) => e.url === own) ? [{ url: own, logRange: LOG_RANGE[net] }, ...list] : list;
}
