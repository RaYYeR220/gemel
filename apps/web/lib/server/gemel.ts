import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHAINS,
  OrderNotFound,
  batchFeed,
  createGemel,
  inventoryMoves,
  loadDeployment,
  publicReadEndpoints,
  readTransport,
  widestLogRange,
  type BatchView,
  type ChainKey,
  type Gemel,
  type Instance,
  type ReadContext,
  type ReadEndpoint,
} from '@gemel/sdk';
import { createPublicClient, type PublicClient, type Transport } from 'viem';
import { loadScoreSnapshot, scoreReader, type ScoreState } from './scoreboard';

/** What the web read path adds to the SDK client on a live deployment. */
export interface WebReads {
  /** The scoreboard with the cursor it was counted to, so other instances can resume from it. */
  scoreState(): Promise<ScoreState>;
  /** A cursor another instance reached. */
  adoptScore(snapshot: unknown): void;
  /** Batch views another instance traced; the final ones are not traced again here. */
  adoptBatches(views: readonly BatchView[]): void;
  /** The newest batches traced within about `budgetMs`; `partial` when some were still being traced. */
  recentBatchesWithin(limit: number, budgetMs: number): Promise<{ batches: BatchView[]; partial: boolean }>;
}

export type WebGemel = Gemel & Partial<WebReads>;

const clients = new Map<Instance, WebGemel>();

/** The shared client for `instance` (default `main`). With `GEMEL_FIXTURES=1`, answers come from `test/fixtures/`. */
export function getGemel(instance: Instance = 'main'): WebGemel {
  let g = clients.get(instance);
  if (!g) {
    // Deliberate: VERCEL is set only on hosted deployments; local `next start` (NODE_ENV=production) may still use fixtures.
    // Fixtures are for local and test runs; a hosted deployment always reads the chains.
    const fixtures = process.env.GEMEL_FIXTURES === '1' && !process.env.VERCEL;
    g = fixtures ? fixtureGemel(instance) : liveGemel(instance);
    clients.set(instance, g);
  }
  return g;
}

type Net = ChainKey | 'lasna';
const NETS: readonly Net[] = ['base', 'unichain', 'lasna'];
const OWN_RPC: Record<Net, string | undefined> = {
  base: process.env.GEMEL_RPC_BASE,
  unichain: process.env.GEMEL_RPC_UNICHAIN,
  lasna: process.env.GEMEL_RPC_LASNA,
};

/**
 * Older batches and moves are looked for only this far behind Lasna's head (~1.1 s blocks: about 2.5 and 3.8 days), so
 * a quiet pool costs at most 20 or 30 Lasna getLogs windows, never a scan back to deployment. Moves are rare; the
 * window is wider so the last few stay on the page.
 */
export const BATCH_LOOKBACK_BLOCKS = 200_000n;
export const MOVE_LOOKBACK_BLOCKS = 300_000n;

/**
 * Reads over every public endpoint of each chain (a `GEMEL_RPC_*` endpoint first, if set), each `eth_getLogs` window
 * as wide as the widest endpoint takes; batches and moves from recent Lasna blocks only; the scoreboard resumed from
 * the committed snapshot.
 */
const readEndpoints = (): Record<Net, ReadEndpoint[]> =>
  Object.fromEntries(NETS.map((n) => [n, publicReadEndpoints(n, OWN_RPC[n])])) as Record<Net, ReadEndpoint[]>;

let processTransports: Record<Net, Transport> | undefined;
/**
 * The process's read transports over the public endpoints, one per chain: every read in this process (the page's
 * reads and the demo signer's balance checks) shares their fallbacks and rate-limit cooldowns.
 */
export function readTransports(): Record<Net, Transport> {
  const endpoints = readEndpoints();
  return (processTransports ??= Object.fromEntries(NETS.map((n) => [n, readTransport(endpoints[n])])) as Record<Net, Transport>);
}

export function readContext(deployment: Gemel['deployment']): { ctx: ReadContext; transports: Record<Net, Transport> } {
  const endpoints = readEndpoints();
  const transports = readTransports();
  const clientOf = (n: Net) => createPublicClient({ chain: CHAINS[n], transport: transports[n] }) as PublicClient;
  const ctx: ReadContext = {
    deployment,
    clients: { base: clientOf('base'), unichain: clientOf('unichain'), lasna: clientOf('lasna') },
    logRange: Object.fromEntries(NETS.map((n) => [n, widestLogRange(endpoints[n])])) as Record<Net, bigint>,
    // Two wide windows at a time: public endpoints throttle bursts of wide getLogs.
    concurrency: 2,
  };
  return { ctx, transports };
}

function liveGemel(instance: Instance): WebGemel {
  const { ctx, transports } = readContext(loadDeployment(instance));
  // The SDK client reads through the same transports (and so the same rate-limit cooldowns) as the overrides below.
  const g = createGemel({ instance, deployment: ctx.deployment, transports, read: { logRange: ctx.logRange } });
  const board = scoreReader(ctx, loadScoreSnapshot(ctx));
  const feed = batchFeed(ctx, Date.now, { lookbackBlocks: BATCH_LOOKBACK_BLOCKS });
  return {
    ...g,
    scoreboard: async () => (await board.state()).board,
    scoreState: () => board.state(),
    adoptScore: (s) => board.adopt(s),
    async recentBatches(limit) {
      // A caller that just took a shared value adopts its views in the same tick; start after it has.
      await new Promise((r) => setTimeout(r, 0));
      return feed.recent(limit);
    },
    adoptBatches: (views) => feed.adopt(views),
    async recentBatchesWithin(limit, budgetMs) {
      await new Promise((r) => setTimeout(r, 0));
      return feed.recentWithin(limit, budgetMs);
    },
    inventoryMoves: (limit) => inventoryMoves(ctx, limit, { lookbackBlocks: MOVE_LOOKBACK_BLOCKS }),
  };
}

/** Fixture files hold bigints as "123n" strings. */
const revive = (_k: string, v: unknown): unknown => (typeof v === 'string' && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);

export function readFixture<T>(name: string, dir = join(process.cwd(), 'test', 'fixtures')): T {
  const file = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'), revive) as { value: T };
  return file.value;
}

const ORDER_FIXTURES = ['order-filled', 'order-refunded', 'order-pending', 'order-stuck'] as const;

function fixtureGemel(instance: Instance): Gemel {
  const reads = {
    status: async () => readFixture('status'),
    scoreboard: async () => readFixture('scoreboard'),
    recentBatches: async (limit: number) => readFixture<unknown[]>('batches').slice(0, limit),
    inventoryMoves: async (limit: number) => readFixture<unknown[]>('moves').slice(0, limit),
    lpShares: async () => readFixture('lp'),
    traceOrder: async (chain: ChainKey, orderId: bigint) => {
      for (const name of ORDER_FIXTURES) {
        const t = readFixture<{ chain: ChainKey; orderId: bigint }>(name);
        if (t.chain === chain && t.orderId === orderId) return t;
      }
      throw new OrderNotFound(chain, orderId);
    },
  };
  // Only the read path is served; a write on a fixture client is a mistake.
  return { instance, ...reads } as unknown as Gemel;
}
