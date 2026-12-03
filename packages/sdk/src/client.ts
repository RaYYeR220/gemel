import { createPublicClient, http, type Address, type Hex, type LocalAccount, type PublicClient, type Transport } from 'viem';
import { gemelClearingAbi, gemelHookAbi } from './abi/index.ts';
import { CHAINS, readRpcUrl } from './chains.ts';
import { loadDeployment } from './deployments.ts';
import type { MathOrder } from './math/batchMath.ts';
import { quoteFromState, type Quote, type SwapIntent } from './quote.ts';
import type { ChainKey } from './results.ts';
import { CHAIN_INDEX, type Deployment, type Instance } from './types.ts';
import { createWriter, type GemelWriter } from './write/index.ts';
import { batchFeed } from './read/batches.ts';
import { BOOK, STATUS, type ReadContext } from './read/context.ts';
import { OrderNotFound, latencyOf, traceOrder } from './read/join.ts';
import { inventoryMoves } from './read/moves.ts';
import { newScoreCache, scoreboard, type ScoreCache } from './read/scoreboard.ts';
import { status } from './read/status.ts';
import { fetchBlockTime } from './read/time.ts';
import type { BatchView, GemelStatus, MoveTrace, OrderTrace, Scoreboard } from './read/types.ts';

type Net = ChainKey | 'lasna';

export interface GemelOptions {
  /** Which deployment to talk to (default `main`). */
  instance?: Instance;
  /** Read endpoints per chain, in place of the defaults and `GEMEL_RPC_*`. */
  rpc?: Partial<Record<Net, string>>;
  /** Signs swaps and liquidity calls; reads need none. */
  account?: LocalAccount;
  /** Read transports per chain, in place of HTTP to `rpc`. */
  transports?: Partial<Record<Net, Transport>>;
  /** A deployment record in place of the committed one for `instance`. */
  deployment?: Deployment;
  /** Tuning for reads: lag retries, the sleep they use, log windows, parallel windows. */
  read?: Pick<ReadContext, 'lag' | 'sleep' | 'logRange' | 'concurrency'>;
  /** Clock in ms. */
  now?: () => number;
}

export interface WatchOptions {
  /** Give up waiting after this long and return the order as it stands (default 90 s). */
  timeoutMs?: number;
  /** How often the hook is asked (default 500 ms). */
  pollMs?: number;
}

export interface Gemel extends Omit<GemelWriter, 'address'> {
  deployment: Deployment;
  /** The signer's address, when there is one. */
  address?: Address;
  /** What `intent` would be paid if it cleared now, alone or with `extra`, at the clearing contract's reserves. */
  quote(intent: SwapIntent, extra?: readonly MathOrder[]): Promise<Quote>;
  /** A Base or Unichain block's time in ms, and its resolution. */
  blockTimeMs(chain: ChainKey, block: bigint): Promise<{ tsMs: number; resolutionMs: 200 | 1000 }>;
  traceOrder(chain: ChainKey, orderId: bigint): Promise<OrderTrace>;
  /**
   * Waits until the order leaves Pending and its trace is complete (or `timeoutMs` passes), then returns the trace. A
   * trace still `incomplete` at the timeout is returned as such: not a latency sample (see `latencySample`).
   */
  watchFill(chain: ChainKey, orderId: bigint, opts?: WatchOptions): Promise<OrderTrace>;
  /** Traces the order placed by `originTx`. */
  latencyOf(chain: ChainKey, originTx: Hex): Promise<OrderTrace>;
  status(): Promise<GemelStatus>;
  /** Event counts since deployment; later calls scan only the blocks since the previous one. */
  scoreboard(): Promise<Scoreboard>;
  /** An LP's shares on the clearing contract with the pool totals they are a fraction of. */
  lpShares(lp: Address): Promise<LpShares>;
  /** The `limit` most recent batches; later calls scan only new Lasna blocks and re-trace only unsettled batches. */
  recentBatches(limit: number): Promise<BatchView[]>;
  inventoryMoves(limit: number): Promise<MoveTrace[]>;
}

/** Raw shares (sqrt-scaled, not token units) held by one LP, the pool's total, and its reserves. */
export interface LpShares {
  shares: bigint;
  totalShares: bigint;
  reserves: { base: bigint; quote: bigint };
}

/** A write was asked of a client made without an account. */
export class NoSigner extends Error {
  constructor(what: string) {
    super(`${what} needs a signer: create the client with an account`);
    this.name = 'NoSigner';
  }
}

/** The Gemel client: quotes, the read path across the three chains, and, with an account, swaps and liquidity. */
export function createGemel(opts: GemelOptions = {}): Gemel {
  const deployment = opts.deployment ?? loadDeployment(opts.instance ?? 'main');
  const now = opts.now ?? Date.now;
  const transport = (net: Net): Transport => opts.transports?.[net] ?? http(opts.rpc?.[net] ?? readRpcUrl(net));
  const client = (net: Net) => createPublicClient({ chain: CHAINS[net], transport: transport(net) }) as PublicClient;
  const ctx: ReadContext = {
    deployment,
    clients: { base: client('base'), unichain: client('unichain'), lasna: client('lasna') },
    ...opts.read,
  };
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const writer: GemelWriter | undefined = opts.account
    ? createWriter({
        account: opts.account,
        deployment,
        transports: { base: { read: transport('base') }, unichain: { read: transport('unichain') } },
        lasna: transport('lasna'),
        now,
      })
    : undefined;
  const w = (what: keyof GemelWriter): GemelWriter => {
    if (!writer) throw new NoSigner(what);
    return writer;
  };

  let scoreCache: ScoreCache | undefined;
  // Remembers the batches already read, so repeated calls scan and trace only what is new.
  const batches = batchFeed(ctx, now);

  const watchFill = async (chain: ChainKey, orderId: bigint, wo: WatchOptions = {}): Promise<OrderTrace> => {
    const timeoutMs = wo.timeoutMs ?? 90_000;
    const pollMs = wo.pollMs ?? 500;
    const t0 = now();
    const hook = deployment.chains[chain].hook;
    let observedAtMs: number | undefined;
    for (;;) {
      const [order, rec] = await Promise.all([
        ctx.clients[chain].readContract({ address: hook, abi: gemelHookAbi, functionName: 'orders', args: [orderId] }),
        ctx.clients.lasna.readContract({
          address: deployment.lasna.rc,
          abi: gemelClearingAbi,
          functionName: 'orderOf',
          args: [CHAIN_INDEX[chain], orderId],
        }),
      ]);
      // Filled, refunded or reclaimed on its chain, or closed on Reactive while still pending there (stuck).
      const closed = order.status > STATUS.PENDING || (order.status === STATUS.PENDING && rec.state === BOOK.REVERSED);
      if (closed) {
        observedAtMs ??= now();
        const trace = { ...(await traceOrder(ctx, chain, orderId)), observedAtMs };
        // A leg the endpoint does not serve yet: trace again until it does, or until the time is up.
        if (!trace.incomplete || now() - t0 >= timeoutMs) return trace;
      } else if (now() - t0 >= timeoutMs) {
        if (order.status === STATUS.NONE) throw new OrderNotFound(chain, orderId);
        return traceOrder(ctx, chain, orderId);
      }
      await sleep(pollMs);
    }
  };

  return {
    deployment,
    address: writer?.address,

    async quote(intent, extra = []) {
      const [base, quote] = await ctx.clients.lasna.readContract({
        address: deployment.lasna.rc,
        abi: gemelClearingAbi,
        functionName: 'reserves',
      });
      return quoteFromState({ base, quote }, intent, extra);
    },
    blockTimeMs: (chain, block) => fetchBlockTime(ctx.clients[chain], chain, block, { sleep: ctx.sleep }),
    traceOrder: (chain, orderId) => traceOrder(ctx, chain, orderId),
    watchFill,
    latencyOf: (chain, originTx) => latencyOf(ctx, chain, originTx),
    status: () => status(ctx),
    async scoreboard() {
      scoreCache ??= newScoreCache(ctx);
      return scoreboard(ctx, scoreCache);
    },
    async lpShares(lp) {
      const rc = deployment.lasna.rc;
      const c = ctx.clients.lasna;
      const [shares, totalShares, [base, quote]] = await Promise.all([
        c.readContract({ address: rc, abi: gemelClearingAbi, functionName: 'sharesOf', args: [lp] }),
        c.readContract({ address: rc, abi: gemelClearingAbi, functionName: 'totalShares' }),
        c.readContract({ address: rc, abi: gemelClearingAbi, functionName: 'reserves' }),
      ]);
      return { shares, totalShares, reserves: { base, quote } };
    },
    recentBatches: (limit) => batches.recent(limit),
    inventoryMoves: (limit) => inventoryMoves(ctx, limit),

    signSwap: (p, nonce) => w('signSwap').signSwap(p, nonce),
    resolveMinOut: (p) => w('resolveMinOut').resolveMinOut(p),
    sendSigned: (chain, raw, sentAtMs) => w('sendSigned').sendSigned(chain, raw, sentAtMs),
    broadcast: (chain, raw) => w('broadcast').broadcast(chain, raw),
    placedBy: (chain, txHash, sentAtMs) => w('placedBy').placedBy(chain, txHash, sentAtMs),
    pendingNonce: (chain) => w('pendingNonce').pendingNonce(chain),
    holdings: (chain) => w('holdings').holdings(chain),
    swap: (p) => w('swap').swap(p),
    ensureApprovals: (chain) => w('ensureApprovals').ensureApprovals(chain),
    deposit: (chain, b, q) => w('deposit').deposit(chain, b, q),
    requestWithdraw: (chain, s, mb, mq) => w('requestWithdraw').requestWithdraw(chain, s, mb, mq),
    reclaim: (chain, orderId) => w('reclaim').reclaim(chain, orderId),
  };
}
