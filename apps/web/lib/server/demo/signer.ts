import 'server-only';
import { createPublicClient, http, type PublicClient, type Transport } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CHAINS,
  ROUTER_TTL_SEC,
  SWAP_GAS_LIMIT,
  createGemel,
  createWriter,
  loadDeployment,
  sendRpcUrl,
  swapCall,
  validateSwap,
  type ChainKey,
  type Gemel,
  type GemelWriter,
  type Hex,
  type ResolvedSwap,
} from '@gemel/sdk';
import { readTransports } from '@/lib/server/gemel';

/** The env variable that holds the demo signer's key. Read here and nowhere else; never echoed. */
const KEY_VAR = 'GEMEL_DEMO_KEY';

/** Every request the demo signer sends gives up after 4 s; nonce reads are tried once more. */
export const RPC_TIMEOUT_MS = 4_000;
const RPC_OPTS = { timeout: RPC_TIMEOUT_MS, retryCount: 1 } as const;
/**
 * The broadcast goes out exactly once, to exactly one endpoint: no transport retry, never through `fallback()`. A
 * second attempt of a transaction that already reached the pool can come back "nonce too low" (it was mined in
 * between), which reads as a refusal and would refund an order that was sent; another endpoint can answer for a
 * different pool. One attempt keeps its answer, or its silence, true. (viem's `sendRawTransaction` never retries on its
 own either; `broadcast_sentOnceToOneEndpoint` fails if a retry or a second endpoint is ever added.)
 */
export const BROADCAST_RPC_OPTS = { timeout: RPC_TIMEOUT_MS, retryCount: 0 } as const;

/**
 * The demo's fees, pinned per chain (wei): every demo transaction on a chain carries the same tip and fee cap. A
 * transaction signed again at a nonce the pool already holds is then never a replacement (that needs a higher fee),
 * only "replacement transaction underpriced", a refusal: an earlier click's order can never be overwritten. The caps
 * sit far above the testnets' base fees (read 3 Dec 2026: Base Sepolia 0.005 gwei, Unichain Sepolia 0.0005 gwei, tip
 * 0.001 gwei on both); a swap's 350k gas at the cap is at most 0.000035 ETH on Base, 0.0000175 ETH on Unichain.
 */
export const DEMO_FEES: Record<ChainKey, { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> = {
  base: { maxFeePerGas: 100_000_000n, maxPriorityFeePerGas: 2_000_000n },
  unichain: { maxFeePerGas: 50_000_000n, maxPriorityFeePerGas: 2_000_000n },
};

/**
 * What the demo needs from a Gemel client with a signer. `pendingNonce` reads the send endpoint (the sequencer-facing
 * `sepolia.base.org` / `sepolia.unichain.org`), which counts what it has pooled. `signSwap` signs locally at the pinned
 * fees (no request); `broadcast` sends once (see `BROADCAST_RPC_OPTS`) and returns the hash or the endpoint's error.
 */
export type DemoSigner = Pick<Gemel, 'quote' | 'status' | 'inventoryMoves'> &
  Pick<GemelWriter, 'signSwap' | 'broadcast' | 'placedBy' | 'pendingNonce' | 'holdings'> & { address: Hex };

/** The demo has no signer: the key is missing or is not a 32-byte hex key. The message never holds the value. */
export class SignerMissing extends Error {
  constructor(why: 'unset' | 'malformed' | 'fixtures') {
    super(
      why === 'unset'
        ? `${KEY_VAR} is not set`
        : why === 'fixtures'
          ? 'the demo signer is off while the data API serves recorded fixtures'
          : `${KEY_VAR} is not a 32-byte hex key`,
    );
    this.name = 'SignerMissing';
  }
}

let signer: DemoSigner | undefined;

/** The key in `0x` form if the variable holds a 32-byte hex key (with or without the prefix). */
function keyHex(env: Record<string, string | undefined>): Hex | undefined {
  const raw = env[KEY_VAR]?.trim();
  if (!raw) return undefined;
  const hex = raw.startsWith('0x') ? raw : `0x${raw}`;
  return /^0x[0-9a-fA-F]{64}$/.test(hex) ? (hex as Hex) : undefined;
}

/** The data API answers from recorded fixtures (local and test runs only, as in `getGemel`): nothing may be sent. */
const servesFixtures = (env: Record<string, string | undefined>) => env.GEMEL_FIXTURES === '1' && !env.VERCEL;

/** Whether the server has a demo key (its format checked, its value never read out) and reads the real chains. */
export function demoConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return !servesFixtures(env) && keyHex(env) !== undefined;
}

/** The shared demo signer: a Gemel client whose account signs locally with the demo key, on time-bounded endpoints. */
export function getDemoSigner(): DemoSigner {
  if (signer) return signer;
  if (servesFixtures(process.env)) throw new SignerMissing('fixtures');
  if (!process.env[KEY_VAR]?.trim()) throw new SignerMissing('unset');
  const hex = keyHex(process.env);
  if (!hex) throw new SignerMissing('malformed');
  let account;
  try {
    account = privateKeyToAccount(hex);
  } catch {
    // Whatever the library says about a bad key stays here.
    throw new SignerMissing('malformed');
  }
  // Reads (balances, allowances, quotes) go over every public endpoint with fallback and backoff, shared with the
  // page's reads: one throttled endpoint (Unichain's own RPC answers 429 to busy shared IPs) never turns the demo off.
  const read = (net: ChainKey | 'lasna'): Transport => readTransports()[net];
  const send = (chain: ChainKey): Transport => http(sendRpcUrl(chain), RPC_OPTS);
  const writer = createWriter({
    account,
    transports: { base: { read: read('base'), send: send('base') }, unichain: { read: read('unichain'), send: send('unichain') } },
    lasna: read('lasna'),
  });
  const g = createGemel({ transports: { base: read('base'), unichain: read('unichain'), lasna: read('lasna') } });
  const deployment = loadDeployment('main');
  const once = (chain: ChainKey) =>
    createPublicClient({ chain: CHAINS[chain], transport: http(sendRpcUrl(chain), BROADCAST_RPC_OPTS) }) as PublicClient;
  const broadcaster = { base: once('base'), unichain: once('unichain') };
  signer = {
    address: account.address,
    quote: g.quote,
    status: g.status,
    inventoryMoves: g.inventoryMoves,
    signSwap: async (p, nonce) => {
      const nowSec = Math.floor(Date.now() / 1000);
      validateSwap(p, nowSec);
      // The demo always decides the minimum fill itself; `swapCall` refuses a swap without one.
      const call = swapCall(p as ResolvedSwap, { deployment, trader: account.address, routerDeadline: nowSec + ROUTER_TTL_SEC });
      return account.signTransaction({
        type: 'eip1559',
        chainId: CHAINS[p.chain].id,
        to: call.to,
        data: call.data,
        value: 0n,
        nonce,
        gas: SWAP_GAS_LIMIT,
        ...DEMO_FEES[p.chain],
      });
    },
    broadcast: (chain, raw) => broadcaster[chain].sendRawTransaction({ serializedTransaction: raw }),
    placedBy: writer.placedBy,
    pendingNonce: writer.pendingNonce,
    holdings: writer.holdings,
  };
  return signer;
}

/** The click cannot send in time: the signer lock is held too long, or too little of the click's time is left. */
export class Busy extends Error {
  constructor(public readonly chain: ChainKey, public readonly retryAfterSec: number) {
    super(`the demo signer on ${chain} is busy`);
    this.name = 'Busy';
  }
}

/**
 * Errors a node returns while validating a transaction, before it enters the pool: only these mean it was not sent.
 * "already known" means the pool holds it: accepted.
 */
const REFUSED =
  /insufficient funds|intrinsic gas too low|(max fee per gas|fee cap) (less than|below) (the )?block base fee|exceeds block gas limit|invalid sender|nonce too low|replacement transaction underpriced/i;
const ALREADY_KNOWN = /\b(already known|known transaction|already imported)\b/i;

/**
 * How a failed broadcast ended: `accepted` (the pool already holds it), `refused` (a pre-pool validation error from
 * the list above: it was not sent), or `unknown` (anything else, a timeout or a gateway error included: it may have
 * reached the chain, and counts as sent).
 */
export function broadcastFailure(err: unknown): 'accepted' | 'refused' | 'unknown' {
  for (let e: unknown = err, i = 0; e instanceof Error && i < 8; e = e.cause, i++) {
    const text = `${e.message} ${(e as { details?: unknown }).details ?? ''}`;
    if (ALREADY_KNOWN.test(text)) return 'accepted';
    if (REFUSED.test(text)) return 'refused';
  }
  return 'unknown';
}

/** One holder at a time; waiters are served in arrival order, each giving up after `timeoutMs`. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async acquire(timeoutMs: number): Promise<(() => void) | undefined> {
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const prev = this.tail;
    this.tail = prev.then(() => mine);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), Math.max(0, timeoutMs))));
    const got = await Promise.race([prev.then(() => 'ok' as const), timedOut]);
    clearTimeout(timer);
    if (got === 'late') {
      // Our turn still comes; pass it straight on so the queue keeps moving.
      void prev.then(release);
      return undefined;
    }
    return release;
  }
}

/** Nothing is broadcast with less than this left of the click's time; every step before the broadcast ends by then. */
export const MIN_SEND_MS = 4_000;
/** After a broadcast the lock is held until the send endpoint counts the transactions: polled this often, ... */
export const COUNT_POLL_MS = 150;
/** ... for at most this long (and never past the click's deadline). */
export const COUNT_CAP_MS = 2_500;

export interface NonceKeeperOptions {
  /** How long a click waits for the chain's signer before it is told to retry (default 8 s). */
  lockTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Resolves after `ms`: bounds the pending-count read. */
  timeout?: (ms: number) => Promise<void>;
}

/** What a run under the lock reports back: its own result, and how many nonces from `nonce` the endpoint should now count. */
export interface Counted<T> {
  value: T;
  /** One past the highest nonce (counted from `nonce`) whose broadcast was not refused: what the endpoint should count. */
  handed: number;
}

/**
 * The demo signer's nonces, one chain at a time, with no count of its own: inside the chain's lock the nonce is the
 * send endpoint's pending count. The lock is held after the broadcast until that count has moved past the new
 * transactions (polled every 150 ms, for at most 2.5 s and never past the click's deadline), so the next click reads a
 * count that includes them. If the count does not move in that time the lock is released anyway; the next click reads
 * the count again, so a dropped transaction's nonce is simply used again and a pooled one is skipped, on any instance.
 */
export class NonceKeeper {
  private readonly locks = new Map<ChainKey, Mutex>();
  private readonly lockTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeout: (ms: number) => Promise<void>;

  constructor(
    private readonly pending: (chain: ChainKey) => Promise<number>,
    opts: NonceKeeperOptions = {},
  ) {
    this.lockTimeoutMs = opts.lockTimeoutMs ?? 8_000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeout = opts.timeout ?? this.sleep;
  }

  /**
   * Under `chain`'s lock: reads the send endpoint's pending count `n`, runs `fn(n)` (which signs from `n` and
   * broadcasts), then holds the lock until the endpoint counts `n + handed` (`waitCounted`). The lock wait and the
   * count read end while `MIN_SEND_MS` of the click is left, or the click is told to retry (`Busy`) with nothing
   * signed; a count that cannot be read does the same.
   */
  async withNonce<T>(
    chain: ChainKey,
    fn: (nonce: number) => Promise<Counted<T>>,
    opts: { deadlineMs?: number } = {},
  ): Promise<{ value: T; nonce: number }> {
    const retry = Math.ceil(this.lockTimeoutMs / 1000);
    const sendBy = opts.deadlineMs === undefined ? Infinity : opts.deadlineMs - MIN_SEND_MS;
    const wait = Math.min(this.lockTimeoutMs, sendBy - this.now());
    if (wait <= 0) throw new Busy(chain, retry);
    let lock = this.locks.get(chain);
    if (!lock) this.locks.set(chain, (lock = new Mutex()));
    const release = await lock.acquire(wait);
    if (!release) throw new Busy(chain, retry);
    try {
      // A count that cannot be read is no nonce: the click is told to retry, with nothing signed.
      const read = this.pending(chain).then(
        (n) => n,
        () => undefined,
      );
      const left = sendBy - this.now();
      const nonce = Number.isFinite(left)
        ? await Promise.race([read, this.timeout(Math.max(0, left)).then(() => undefined)])
        : await read;
      if (nonce === undefined || this.now() > sendBy) throw new Busy(chain, retry);
      const { value, handed } = await fn(nonce);
      if (handed > 0) await this.waitCounted(chain, nonce + handed, opts.deadlineMs);
      return { value, nonce };
    } finally {
      release();
    }
  }

  /**
   * Polls the send endpoint's pending count until it reaches `target`, for at most `COUNT_CAP_MS` and the deadline;
   * whether it got there. Call it only while holding `chain`'s lock (a burst polls both of its chains at once).
   */
  async waitCounted(chain: ChainKey, target: number, deadlineMs?: number): Promise<boolean> {
    const end = Math.min(this.now() + COUNT_CAP_MS, deadlineMs ?? Infinity);
    for (;;) {
      if (this.now() >= end) return false;
      // Each read is bounded by what is left of the cap; an unanswered or failed read is not a count.
      const read = this.pending(chain).catch(() => -1);
      const count = await Promise.race([read, this.timeout(Math.max(0, end - this.now())).then(() => -1)]);
      if (count >= target) return true;
      if (this.now() + COUNT_POLL_MS > end) return false;
      await this.sleep(COUNT_POLL_MS);
    }
  }
}

let keeper: NonceKeeper | undefined;

/** The instance's nonce keeper for the demo signer. */
export function demoNonces(): NonceKeeper {
  return (keeper ??= new NonceKeeper((chain) => getDemoSigner().pendingNonce(chain)));
}
