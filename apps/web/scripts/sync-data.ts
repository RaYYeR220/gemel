// Copies the committed result files into data/results/ and snapshots the last 30 batches into data/recent-batches.json.
// A result whose file does not exist yet is skipped; a failed live read leaves the previous snapshot in place.
// Runs in `prebuild`; the copies are committed.
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGemel } from '@gemel/sdk';
import { batchDTO } from '../lib/dto.ts';
import { RESULT_NAMES } from '../lib/server/results.ts';

const webDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoResults = join(webDir, '..', '..', 'results');
const outDir = join(webDir, 'data', 'results');
mkdirSync(outDir, { recursive: true });

const copied: string[] = [];
const missing: string[] = [];
for (const name of RESULT_NAMES) {
  const from = join(repoResults, `${name}.json`);
  if (existsSync(from)) {
    copyFileSync(from, join(outDir, `${name}.json`));
    copied.push(name);
  } else {
    missing.push(name);
  }
}
console.log(`results copied: ${copied.join(', ') || 'none'}; not measured yet: ${missing.join(', ') || 'none'}`);

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms} ms`)), ms))]);

try {
  const batches = await withTimeout(createGemel().recentBatches(30), 90_000);
  writeFileSync(
    join(webDir, 'data', 'recent-batches.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), batches: batches.map(batchDTO) }, null, 2) + '\n',
  );
  console.log(`recent batches: ${batches.length}`);
} catch (err) {
  console.warn(`recent batches not refreshed: ${(err as Error).message}`);
}
process.exit(0);
