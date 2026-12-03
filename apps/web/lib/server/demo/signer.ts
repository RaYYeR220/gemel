import 'server-only';
import { privateKeyToAccount } from 'viem/accounts';
import { createGemel, type ChainKey, type Gemel, type Hex } from '@gemel/sdk';

/** The env variable that holds the demo signer's key. Read here and nowhere else; never echoed. */
const KEY_VAR = 'GEMEL_DEMO_KEY';

/** What the demo needs from a Gemel client with a signer. */
export type DemoSigner = Pick<
  Gemel,
  'quote' | 'signSwap' | 'broadcast' | 'placedBy' | 'pendingNonce' | 'holdings' | 'status' | 'inventoryMoves'
> & { address: Hex };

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

/** The shared demo signer: a Gemel client whose account signs locally with the demo key. */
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
  const g = createGemel({ account });
  signer = Object.assign(g, { address: account.address });
  return signer;
}

/** Another click holds this chain's signer for too long: the caller should try again in `retryAfterSec`. */
export class Busy extends Error {
  constructor(public readonly chain: ChainKey, public readonly retryAfterSec: number) {
    super(`the demo signer on ${chain} is busy`);
    this.name = 'Busy';
  }
}

/** A send refused for its nonce: one already used, or a pending transaction at the same nonce. */
export function isNonceError(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e instanceof Error && i < 6; e = e.cause, i++) {
    if (/nonce too low|replacement (transaction )?underpriced|nonce has already been used/i.test(e.message)) return true;
  }
  return false;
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
    const timedOut = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), timeoutMs)));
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

export interface NonceKeeperOptions {
  /** How long a click waits for the chain's signer before it is told to retry (default 8 s). */
  lockTimeoutMs?: number;
  /** How long this instance's own count is trusted over the endpoint's (default 20 s). */
  cursorTtlMs?: number;
  now?: () => number;
}

/**
 * Hands out the demo signer's nonces, one chain at a time. Inside the chain's lock the nonce is the endpoint's pending
 * count, raised to this instance's own count (one past the last nonce it broadcast) while that count is under 20 s
 * old: long enough to cover an endpoint that has not caught up, short enough that a count gone wrong (a transaction
 * dropped, another instance sending) heals by itself. Every broadcast is reported back: `sent` moves the count up;
 * `unsent` (a refused broadcast, or one whose receipt never came) moves it down to that nonce, so a nonce the chain
 * never took is used again rather than skipped.
 */
export class NonceKeeper {
  private readonly locks = new Map<ChainKey, Mutex>();
  private readonly cursor = new Map<ChainKey, { next: number; atMs: number }>();
  private readonly lockTimeoutMs: number;
  private readonly cursorTtlMs: number;
  private readonly now: () => number;

  constructor(
    private readonly pending: (chain: ChainKey) => Promise<number>,
    opts: NonceKeeperOptions = {},
  ) {
    this.lockTimeoutMs = opts.lockTimeoutMs ?? 8_000;
    this.cursorTtlMs = opts.cursorTtlMs ?? 20_000;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Runs `fn` with the chain's next nonce while holding the chain's lock (released when `fn` settles). If `fn` throws a
   * nonce error, it runs once more with a nonce read afresh, at least one past the refused one.
   */
  async withNonce<T>(chain: ChainKey, fn: (nonce: number) => Promise<T>): Promise<T> {
    let lock = this.locks.get(chain);
    if (!lock) this.locks.set(chain, (lock = new Mutex()));
    const release = await lock.acquire(this.lockTimeoutMs);
    if (!release) throw new Busy(chain, Math.ceil(this.lockTimeoutMs / 1000));
    try {
      const nonce = await this.take(chain);
      try {
        return await fn(nonce);
      } catch (err) {
        if (!isNonceError(err)) throw err;
        return await fn(Math.max(await this.take(chain), nonce + 1));
      }
    } finally {
      release();
    }
  }

  /** `nonce` was accepted by the chain's send endpoint. */
  sent(chain: ChainKey, nonce: number): void {
    const c = this.live(chain);
    this.cursor.set(chain, { next: Math.max(c?.next ?? 0, nonce + 1), atMs: this.now() });
  }

  /** `nonce` was refused, or its receipt never came: the count goes back to it, so the next click may use it again. */
  unsent(chain: ChainKey, nonce: number): void {
    const c = this.live(chain);
    if (c && nonce < c.next) this.cursor.set(chain, { next: nonce, atMs: this.now() });
  }

  /** The instance's own count while it is fresh; undefined once it is older than the TTL. */
  private live(chain: ChainKey): { next: number; atMs: number } | undefined {
    const c = this.cursor.get(chain);
    if (c && this.now() - c.atMs < this.cursorTtlMs) return c;
    this.cursor.delete(chain);
    return undefined;
  }

  private async take(chain: ChainKey): Promise<number> {
    const fromChain = await this.pending(chain);
    return Math.max(fromChain, this.live(chain)?.next ?? 0);
  }
}

let keeper: NonceKeeper | undefined;

/** The instance's nonce keeper for the demo signer. */
export function demoNonces(): NonceKeeper {
  return (keeper ??= new NonceKeeper((chain) => getDemoSigner().pendingNonce(chain)));
}

/** `fn` with the demo signer's next nonce on `chain`, under that chain's lock. */
export function withNonce<T>(chain: ChainKey, fn: (nonce: number) => Promise<T>): Promise<T> {
  return demoNonces().withNonce(chain, fn);
}
