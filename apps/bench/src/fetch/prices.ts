import type { PricesFile } from '@gemel/sdk';
import { parseKlines } from './klines.ts';
import { sleep } from './rpc.ts';

export const KLINES_URL = 'https://data-api.binance.vision/api/v3/klines';

/** One-second ETHUSDT closes over [fromSec, toSec), fetched 1000 rows per request, at most ~4 requests per second. */
export async function fetchPrices(fromSec: number, toSec: number): Promise<PricesFile> {
  const rows: [number, number][] = [];
  let cursor = fromSec;
  let requests = 0;
  while (cursor < toSec) {
    const url = `${KLINES_URL}?symbol=ETHUSDT&interval=1s&startTime=${cursor * 1000}&limit=1000`;
    let batch: [number, number][] | undefined;
    for (let i = 0; i < 4 && !batch; i++) {
      const res = await fetch(url);
      if (res.ok) batch = parseKlines((await res.json()) as unknown[][]);
      else await sleep(1000 * 2 ** i);
    }
    if (!batch) throw new Error(`klines: request failed at ${cursor}`);
    requests++;
    if (batch.length === 0) throw new Error(`klines: empty page at ${cursor}`);
    for (const r of batch) if (r[0] < toSec) rows.push(r);
    cursor = batch[batch.length - 1][0] + 1;
    await sleep(250);
  }
  console.log(`prices: ${rows.length} rows in ${requests} requests`);
  return { schema: 'gemel.prices1s/1', source: 'binance:ETHUSDT:1s', rows };
}
