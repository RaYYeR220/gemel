import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OrderNotFound, createGemel, type ChainKey, type Gemel, type Instance } from '@gemel/sdk';

const clients = new Map<Instance, Gemel>();

/** The shared client for `instance` (default `main`). With `GEMEL_FIXTURES=1`, answers come from `test/fixtures/`. */
export function getGemel(instance: Instance = 'main'): Gemel {
  let g = clients.get(instance);
  if (!g) {
    // Deliberate: VERCEL is set only on hosted deployments; local `next start` (NODE_ENV=production) may still use fixtures.
    // Fixtures are for local and test runs; a hosted deployment always reads the chains.
    const fixtures = process.env.GEMEL_FIXTURES === '1' && !process.env.VERCEL;
    g = fixtures ? fixtureGemel(instance) : createGemel({ instance });
    clients.set(instance, g);
  }
  return g;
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
