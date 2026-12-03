// Saves live answers into test/fixtures/ for the data API tests and the GEMEL_FIXTURES=1 client: one status, the
// scoreboard, 20 batches, the moves, and order traces for a filled, a refunded, a pending and a stuck order. The
// refunded, pending and stuck traces are taken from the live pool when it has them and otherwise derived from a real
// fill, and say so in `synthetic`. Bigints are written as "123n" strings.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGemel, type OrderTrace } from '@gemel/sdk';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');
mkdirSync(dir, { recursive: true });
const capturedAt = new Date().toISOString();

function save(name: string, value: unknown, synthetic?: { from: string; change: string }): void {
  const text = JSON.stringify({ capturedAt, ...(synthetic ? { synthetic } : {}), value }, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v), 2);
  writeFileSync(join(dir, `${name}.json`), text + '\n');
  console.log(`saved ${name}`);
}

const g = createGemel();
save('status', await g.status());
save('scoreboard', await g.scoreboard());
const batches = await g.recentBatches(20);
save('batches', batches);
save('moves', await g.inventoryMoves(10));

const traces = batches.flatMap((b) => b.orders);
const live = (o: OrderTrace['outcome']) => traces.find((t) => t.outcome === o && !t.incomplete);
const filled = live('filled');
if (!filled) throw new Error('no filled order among the recent batches');
const from = `${filled.chain} #${filled.orderId} (filled)`;
save('order-filled', filled);

const refunded = live('refunded');
if (refunded) save('order-refunded', refunded);
else {
  const { latencyMs, ...rest } = filled;
  save(
    'order-refunded',
    { ...rest, orderId: filled.orderId + 1000n, outcome: 'refunded', amountOut: 0n, refundLatencyMs: latencyMs },
    { from, change: 'outcome refunded, amountOut 0, refundLatencyMs = latencyMs, order id +1000' },
  );
}

const { latencyMs: _l, settle: _s, batch: _b, ...open } = filled;
save(
  'order-pending',
  { ...open, orderId: filled.orderId + 2000n, outcome: 'pending', amountOut: 0n },
  { from, change: 'no settle, batch or latency; outcome pending, amountOut 0, order id +2000' },
);
save(
  'order-stuck',
  { ...open, orderId: filled.orderId + 3000n, outcome: 'stuck', amountOut: 0n },
  { from, change: 'no settle, batch or latency; outcome stuck, amountOut 0, order id +3000' },
);
process.exit(0);
