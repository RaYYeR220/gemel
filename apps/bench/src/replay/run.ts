import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main as prepare, repoRoot } from './prepare.ts';
import { main as scoreMain } from './score.ts';

/**
 * `pnpm replay`: makes data/replay-input.json, runs the Foundry replay once per depth level (the pinned level
 * writes results/raw/replay-ledger.json, the others replay-ledger-<label>.json) and scores them into
 * results/replay.json. GEMEL_REPLAY_DEPTHS=0 runs only the pinned level; GEMEL_REPLAY_SKIP_FORGE=1 only rescores.
 */
function main() {
  const root = repoRoot();
  const input = prepare(root);
  const only = process.env.GEMEL_REPLAY_DEPTHS?.split(',').map(Number);
  if (process.env.GEMEL_REPLAY_SKIP_FORGE !== '1') {
    input.depths.forEach((d, i) => {
      if (only && !only.includes(i)) return;
      console.log(`forge replay, depth ${d.label}`);
      const started = Date.now();
      const r = spawnSync('forge', ['test', '--match-test', 'test_replay_full', '-vv'], {
        cwd: join(root, 'contracts'),
        env: { ...process.env, GEMEL_REPLAY: '1', FOUNDRY_PROFILE: 'replay', GEMEL_REPLAY_DEPTH: String(i) },
        stdio: 'inherit',
      });
      if (r.status !== 0) throw new Error(`forge replay failed at depth ${d.label} (exit ${r.status})`);
      console.log(`  ${((Date.now() - started) / 1000).toFixed(0)} s`);
    });
  }
  scoreMain(root);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
