// Copies the committed result files into data/results/, snapshots the last 30 batches into data/recent-batches.json,
// and brings data/scoreboard.json (the event counts and the block each source was counted to) up to the head,
// counting forward from the committed one. The app resumes its scoreboard from that file, so a cold instance never
// rescans from deployment. A result whose file does not exist yet is skipped; a failed live read leaves the previous
// snapshot in place (a scoreboard that got part of the way is written as far as it got).
// Runs in `prebuild`; the outputs are committed.
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportScoreCache, loadDeployment, newScoreCache, readScoreboard, scoreCursor, type ScoreCache } from '@gemel/sdk';
import { batchDTO } from '../lib/dto.ts';
import { getGemel, readContext } from '../lib/server/gemel.ts';
import { describeError } from '../lib/server/log.ts';
import { RESULT_NAMES } from '../lib/server/results.ts';
import { SCORE_MAX_BLOCKS, loadScoreSnapshot, scoreboardFile, type ScoreboardFile } from '../lib/server/scoreboard.ts';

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
  const batches = await withTimeout(getGemel().recentBatches(30), 90_000);
  writeFileSync(
    join(webDir, 'data', 'recent-batches.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), batches: batches.map(batchDTO) }, null, 2) + '\n',
  );
  console.log(`recent batches: ${batches.length}`);
} catch (err) {
  console.warn(`recent batches not refreshed: ${describeError(err)}`);
}
const boardFile = scoreboardFile(webDir);
const { ctx } = readContext(loadDeployment('main'));
const seeded = loadScoreSnapshot(ctx, boardFile);
const cache: ScoreCache = seeded ?? newScoreCache(ctx);
const before = scoreCursor(cache);
const writeBoard = (counts: ScoreboardFile['counts']): void => {
  const to = scoreCursor(cache);
  const file: ScoreboardFile = {
    generatedAt: new Date().toISOString(),
    counts,
    scannedTo: { base: to.base.toString(), unichain: to.unichain.toString(), lasna: to.lasna.toString() },
    snapshot: exportScoreCache(ctx, cache),
  };
  writeFileSync(boardFile, JSON.stringify(file, null, 2) + '\n');
};
// Bounded steps, each written once it succeeds, until every source reaches the head or the time runs out.
const deadline = Date.now() + 240_000;
let steps = 0;
try {
  for (;;) {
    const at = scoreCursor(cache);
    const counts = await withTimeout(readScoreboard(ctx, cache, { maxBlocks: SCORE_MAX_BLOCKS }), Math.max(1, deadline - Date.now()));
    steps++;
    writeBoard(counts);
    const now = scoreCursor(cache);
    const heads = await Promise.all((['base', 'unichain', 'lasna'] as const).map((n) => ctx.clients[n].getBlockNumber()));
    const behind = (['base', 'unichain', 'lasna'] as const).some((n, i) => now[n] < heads[i] - 5n);
    const moved = now.base !== at.base || now.unichain !== at.unichain || now.lasna !== at.lasna;
    if (!behind || !moved || Date.now() > deadline) break;
  }
} catch (err) {
  console.warn(`scoreboard stopped early: ${describeError(err)}`);
}
const after = scoreCursor(cache);
console.log(
  `scoreboard: ${seeded ? 'resumed from snapshot' : 'counted from deployment'}, ${steps} step(s); ` +
    (['base', 'unichain', 'lasna'] as const).map((n) => `${n} ${before[n]} -> ${after[n]}`).join(', '),
);
process.exit(0);
