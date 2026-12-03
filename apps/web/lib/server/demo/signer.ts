import 'server-only';
import { http, type Transport } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createGemel, createWriter, readRpcUrl, sendRpcUrl, type ChainKey, type Gemel, type GemelWriter, type Hex } from '@gemel/sdk';

/** The env variable that holds the demo signer's key. Read here and nowhere else; never echoed. */
const KEY_VAR = 'GEMEL_DEMO_KEY';

/** Every request the demo signer makes gives up after 4 s and is tried once more. */
export const RPC_TIMEOUT_MS = 4_000;
const RPC_OPTS = { timeout: RPC_TIMEOUT_MS, retryCount: 1 } as const;

/**
 * What the demo needs from a Gemel client with a signer. `pendingNonce` reads the send endpoint (the sequencer-facing
 * `sepolia.base.org` / `sepolia.unichain.org`), which counts what it has pooled.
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
  const read = (net: ChainKey | 'lasna'): Transport => http(readRpcUrl(net), RPC_OPTS);
  const send = (chain: ChainKey): Transport => http(sendRpcUrl(chain), RPC_OPTS);
  const writer = createWriter({
    account,
    transports: { base: { read: read('base'), send: send('base') }, unichain: { read: read('unichain'), send: send('unichain') } },
    lasna: read('lasna'),
  });
  const g = createGemel({ transports: { base: read('base'), unichain: read('unichain'), lasna: read('lasna') } });
  signer = {
    address: account.address,
    quote: g.quote,
    status: g.status,
    inventoryMoves: g.inventoryMoves,
    signSwap: writer.signSwap,
    broadcast: writer.broadcast,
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
const ALREADY_KNOWN = /already known|known transaction|already imported/i;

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
  /** Transactions handed to the endpoint from `nonce` on, without a refusal in between. */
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
   * broadcasts), then holds the lock until the endpoint counts `n + handed`. The lock wait and the count read end while
   * `MIN_SEND_MS` of the click is left, or the click is told to retry (`Busy`) with nothing signed. `counted` says
   * whether the endpoint's count reached `n + handed` before the lock was let go.
   */
  async withNonce<T>(
    chain: ChainKey,
    fn: (nonce: number) => Promise<Counted<T>>,
    opts: { deadlineMs?: number } = {},
  ): Promise<{ value: T; nonce: number; counted: boolean }> {
    const retry = Math.ceil(this.lockTimeoutMs / 1000);
    const sendBy = opts.deadlineMs === undefined ? Infinity : opts.deadlineMs - MIN_SEND_MS;
    const wait = Math.min(this.lockTimeoutMs, sendBy - this.now());
    if (wait <= 0) throw new Busy(chain, retry);
    let lock = this.locks.get(chain);
    if (!lock) this.locks.set(chain, (lock = new Mutex()));
    const release = await lock.acquire(wait);
    if (!release) throw new Busy(chain, retry);
    try {
      const read = this.pending(chain);
      read.catch(() => undefined);
      const left = sendBy - this.now();
      const nonce = Number.isFinite(left)
        ? await Promise.race([read, this.timeout(Math.max(0, left)).then(() => undefined)])
        : await read;
      if (nonce === undefined || this.now() > sendBy) throw new Busy(chain, retry);
      const { value, handed } = await fn(nonce);
      const counted = handed === 0 || (await this.untilCounted(chain, nonce + handed, opts.deadlineMs));
      return { value, nonce, counted };
    } finally {
      release();
    }
  }

  /** Polls the send endpoint's pending count until it reaches `target`, for at most `COUNT_CAP_MS` and the deadline. */
  private async untilCounted(chain: ChainKey, target: number, deadlineMs?: number): Promise<boolean> {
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
