import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PricesFile, TapeFile } from '@gemel/sdk';
import { fetchPrices, KLINES_URL } from './prices.ts';
import { fetchTape, windowEndSec, windowTag } from './tape.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const dataDir = join(root, 'data');

function writeWithMeta(file: string, body: string, meta: Record<string, unknown>) {
  writeFileSync(join(dataDir, file), body);
  const sha256 = createHash('sha256').update(body).digest('hex');
  const full = { file, sha256, bytes: Buffer.byteLength(body), fetchedAt: new Date().toISOString(), ...meta };
  writeFileSync(join(dataDir, file.replace(/\.json$/, '.meta.json')), JSON.stringify(full, null, 2) + '\n');
  console.log(`wrote data/${file} (${full.bytes} bytes, sha256 ${sha256.slice(0, 12)})`);
}

async function main() {
  mkdirSync(dataDir, { recursive: true });
  const endSec = windowEndSec();
  const tag = windowTag(endSec);
  const tapeFrom = endSec - 3 * 3600;

  const tape = TapeFile.parse(await fetchTape(tapeFrom, endSec));
  if (tape.trades.length < 1500) throw new Error(`tape too small: ${tape.trades.length}`);
  // one trade per line keeps the committed file diffable
  const tapeBody =
    `{"schema":"${tape.schema}","window":${JSON.stringify(tape.window)},"sources":${JSON.stringify(tape.sources)},"trades":[\n` +
    tape.trades.map((t) => JSON.stringify(t)).join(',\n') + '\n]}\n';
  writeWithMeta(`tape-${tag}.json`, tapeBody, {
    kind: 'mainnet WETH/USDC swap tape',
    window: tape.window,
    rpcs: [...new Set(tape.sources.map((s) => s.rpc))],
    sources: tape.sources,
    rowCount: tape.trades.length,
    rowCountBySource: Object.fromEntries(tape.sources.map((s) => [s.key, s.count])),
  });

  const priceFrom = endSec - 24 * 3600;
  const prices = PricesFile.parse(await fetchPrices(priceFrom, endSec));
  const priceBody =
    `{"schema":"${prices.schema}","source":"${prices.source}","rows":[\n` +
    prices.rows.map((r) => JSON.stringify(r)).join(',\n') + '\n]}\n';
  writeWithMeta(`eth-usd-1s-${tag}.json`, priceBody, {
    kind: 'ETHUSDT one-second closes',
    window: { fromSec: priceFrom, toSec: endSec },
    endpoint: KLINES_URL,
    query: 'symbol=ETHUSDT&interval=1s&limit=1000',
    rowCount: prices.rows.length,
    expectedRows: 24 * 3600,
  });
}

main().catch((e) => { console.error(e); process.exit(1); });
