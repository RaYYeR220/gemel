import 'server-only';
import { createPublicClient, http, type PublicClient, type Transport } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CHAINS, createGemel, createWriter, readRpcUrl, sendRpcUrl, type ChainKey, type Gemel, type GemelWriter, type Hex } from '@gemel/sdk';

/** The env variable that holds the demo signer's key. Read here and nowhere else; never echoed. */
const KEY_VAR = 'GEMEL_DEMO_KEY';

/** Every request the demo signer makes gives up after 4 s and is tried once more, so no read can eat a click's budget. */
const RPC_OPTS = { timeout: 4_000, retryCount: 1 } as const;

/** What the demo needs from a Gemel client with a signer, plus two reads that tell a dropped transaction from a slow one. */
export type DemoSigner = Pick<Gemel, 'quote' | 'status' | 'inventoryMoves'> &
  Pick<GemelWriter, 'signSwap' | 'broadcast' | 'placedBy' | 'pendingNonce' | 'holdings'> & {
    address: Hex;
    /** The signer's mined transaction count on `chain` (the `latest` nonce). */
    latestNonce(chain: ChainKey): Promise<number>;
    /** Whether the read or the send endpoint still knows `hash` (pending or mined). */
    txSeen(chain: ChainKey, hash: Hex): Promise<boolean>;
  };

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
  const client = (t: Transport, chain: ChainKey) => createPublicClient({ chain: CHAINS[chain], transport: t }) as PublicClient;
  const clients = {
    base: { read: client(read('base'), 'base'), send: client(send('base'), 'base') },
    unichain: { read: client(read('unichain'), 'unichain'), send: client(send('unichain'), 'unichain') },
  };
  const known = async (c: PublicClient, hash: Hex) => {
    try {
      return !!(await c.getTransaction({ hash }));
    } catch (err) {
      // viem throws TransactionNotFoundError for a null answer; any other failure is not evidence the tx is gone.
      if (err instanceof Error && err.name === 'TransactionNotFoundError') return false;
      throw err;
    }
  };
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
    latestNonce: (chain) => clients[chain].read.getTransactionCount({ address: account.address, blockTag: 'latest' }),
    txSeen: async (chain, hash) => (await known(clients[chain].read, hash)) || (await known(clients[chain].send, hash)),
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

/** A send refused for its nonce: one already used, or a pending transaction at the same nonce. */
export function isNonceError(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e instanceof Error && i < 6; e = e.cause, i++) {
    if (/nonce too low|replacement (transaction )?underpriced|nonce has already been used/i.test(e.message)) return true;
  }
  return false;
}

/**
 * How a failed broadcast ended. `nonce`: the endpoint refused it because the nonce is taken. `refused`: the endpoint
 * answered with an error, so the transaction is not in its pool. `unknown`: no answer (a timeout, a dropped
 * connection, a gateway error), so it may have reached the chain.
 */
export function broadcastFailure(err: unknown): 'nonce' | 'refused' | 'unknown' {
  if (isNonceError(err)) return 'nonce';
  for (let e: unknown = err, i = 0; e instanceof Error && i < 6; e = e.cause, i++) {
    // A JSON-RPC error object came back: the node looked at the transaction and said no.
    if (e.name === 'RpcRequestError' || typeof (e as { code?: unknown }).code === 'number') return 'refused';
    if (/insufficient funds|intrinsic gas|exceeds block gas limit|invalid sender|fee cap|underpriced|max fee per gas less than/i.test(e.message)) {
      return 'refused';
    }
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

/** The least time a click must have left to sign and send; with less, it is told to retry and nothing is sent. */
export const MIN_SEND_MS = 4_000;
/** How long the mined count must stand still under this instance's count before a missing transaction counts as dropped. */
export const STUCK_MS = 20_000;

/** Reads that tell a dropped transaction from a slow one. */
export interface NonceProbe {
  latestNonce(chain: ChainKey): Promise<number>;
  txSeen(chain: ChainKey, hash: Hex): Promise<boolean>;
}

export interface NonceKeeperOptions {
  /** How long a click waits for the chain's signer before it is told to retry (default 8 s). */
  lockTimeoutMs?: number;
  probe?: NonceProbe;
  now?: () => number;
}

interface ChainNonces {
  /** One past the highest nonce this instance broadcast (or may have). */
  next?: number;
  /** Every nonce this instance broadcast (or may have) and has not yet seen mined, with its transaction. */
  outstanding: Map<number, Hex>;
  /** The mined count when last read, and since when it has stood still below `next`. */
  latest?: number;
  stuckSinceMs?: number;
}

/**
 * Hands out the demo signer's nonces, one chain at a time. Inside the chain's lock the nonce is the higher of the send
 * endpoint's pending count and this instance's own count, one past the highest nonce it broadcast. That count only
 * moves down for a nonce the chain never took:
 * - `unsent`, when the endpoint answered a broadcast with a refusal;
 * - or, on a later click, a dropped transaction. That is one whose nonce is the next to be mined, where the mined count
 *   has stood still under this instance's count for more than 20 s, and neither the read nor the send endpoint knows
 *   the transaction any more.
 * A transaction whose receipt is late, or whose broadcast got no answer, keeps its nonce: it may still land.
 */
export class NonceKeeper {
  private readonly locks = new Map<ChainKey, Mutex>();
  private readonly state = new Map<ChainKey, ChainNonces>();
  private readonly lockTimeoutMs: number;
  private readonly now: () => number;

  constructor(
    private readonly pending: (chain: ChainKey) => Promise<number>,
    private readonly opts: NonceKeeperOptions = {},
  ) {
    this.lockTimeoutMs = opts.lockTimeoutMs ?? 8_000;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Runs `fn` with the chain's next nonce while holding the chain's lock (released when `fn` settles). The wait for the
   * lock ends in time to leave `MIN_SEND_MS` before `deadlineMs`, and a click with less than that left once it holds the
   * lock is told to retry (`Busy`) before anything is signed. If `fn` throws a nonce error, it runs once more with a
   * nonce read afresh, at least one past the refused one.
   */
  async withNonce<T>(chain: ChainKey, fn: (nonce: number) => Promise<T>, opts: { deadlineMs?: number } = {}): Promise<T> {
    const retry = Math.ceil(this.lockTimeoutMs / 1000);
    const left = () => (opts.deadlineMs === undefined ? Infinity : opts.deadlineMs - this.now());
    const wait = Math.min(this.lockTimeoutMs, left() - MIN_SEND_MS);
    if (wait <= 0) throw new Busy(chain, retry);
    let lock = this.locks.get(chain);
    if (!lock) this.locks.set(chain, (lock = new Mutex()));
    const release = await lock.acquire(wait);
    if (!release) throw new Busy(chain, retry);
    try {
      const nonce = await this.take(chain);
      if (left() < MIN_SEND_MS) throw new Busy(chain, retry);
      try {
        return await fn(nonce);
      } catch (err) {
        if (!isNonceError(err)) throw err;
        const again = Math.max(await this.take(chain), nonce + 1);
        if (left() < MIN_SEND_MS) throw new Busy(chain, retry);
        return await fn(again);
      }
    } finally {
      release();
    }
  }

  /**
   * `nonce` was handed to the chain (`hash`): accepted, or broadcast without an answer. The count moves past it and past
   * every nonce still outstanding (filling a gap below them does not hand those out again).
   */
  sent(chain: ChainKey, nonce: number, hash: Hex): void {
    const s = this.of(chain);
    s.outstanding.set(nonce, hash);
    s.next = Math.max(s.next ?? 0, nonce + 1, ...[...s.outstanding.keys()].map((n) => n + 1));
  }

  /** The endpoint refused `nonce` because it is already used or pending: the count moves past it. */
  taken(chain: ChainKey, nonce: number): void {
    const s = this.of(chain);
    s.next = Math.max(s.next ?? 0, nonce + 1);
  }

  /** The send endpoint refused `nonce`'s broadcast: the chain never took it, so the next click may use it. */
  unsent(chain: ChainKey, nonce: number): void {
    const s = this.of(chain);
    if (s.next !== undefined && nonce < s.next) s.next = nonce;
  }

  private of(chain: ChainKey): ChainNonces {
    let s = this.state.get(chain);
    if (!s) this.state.set(chain, (s = { outstanding: new Map() }));
    return s;
  }

  /** Hands back a dropped transaction's nonce, under the conditions in the class comment. */
  private async recoverDropped(chain: ChainKey, s: ChainNonces): Promise<void> {
    const probe = this.opts.probe;
    if (!probe || s.next === undefined) return;
    const latest = await probe.latestNonce(chain);
    for (const n of [...s.outstanding.keys()]) if (n < latest) s.outstanding.delete(n);
    if (s.next <= latest) {
      s.stuckSinceMs = undefined;
      s.latest = latest;
      return;
    }
    if (s.latest !== latest || s.stuckSinceMs === undefined) {
      s.latest = latest;
      s.stuckSinceMs = this.now();
      return;
    }
    if (this.now() - s.stuckSinceMs <= STUCK_MS) return;
    const hash = s.outstanding.get(latest);
    if (!hash || (await probe.txSeen(chain, hash))) return;
    s.outstanding.delete(latest);
    s.next = latest;
    s.stuckSinceMs = undefined;
  }

  private async take(chain: ChainKey): Promise<number> {
    const s = this.of(chain);
    const [fromChain] = await Promise.all([this.pending(chain), this.recoverDropped(chain, s)]);
    return Math.max(fromChain, s.next ?? 0);
  }
}

let keeper: NonceKeeper | undefined;

/** The instance's nonce keeper for the demo signer. */
export function demoNonces(): NonceKeeper {
  return (keeper ??= new NonceKeeper((chain) => getDemoSigner().pendingNonce(chain), {
    probe: {
      latestNonce: (chain) => getDemoSigner().latestNonce(chain),
      txSeen: (chain, hash) => getDemoSigner().txSeen(chain, hash),
    },
  }));
}

/** `fn` with the demo signer's next nonce on `chain`, under that chain's lock. */
export function withNonce<T>(chain: ChainKey, fn: (nonce: number) => Promise<T>, opts?: { deadlineMs?: number }): Promise<T> {
  return demoNonces().withNonce(chain, fn, opts);
}
