import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RealGapResult, TapeFile, type TapeTrade } from '@gemel/sdk';

export interface GapStats {
  twGapBps: number;
  p95GapBps: number;
  maxGap: { ts: number; basePriceE8: number; uniPriceE8: number; gapBps: number; tradeTx: `0x${string}` };
  nBase: number;
  nUni: number;
}

/**
 * Per-second cross-chain gap between the last real-pool price on Base and on Unichain.
 * The gap is |pB - pU| over the mean of both, in bps. Sampling starts once both chains have printed.
 */
export function computeGap(trades: TapeTrade[], fromSec: number, toSec: number): GapStats {
  const sorted = [...trades].sort((a, b) => a.ts - b.ts || a.block - b.block || a.logIndex - b.logIndex);
  const nBase = sorted.filter((t) => t.chain === 'base').length;
  const nUni = sorted.filter((t) => t.chain === 'unichain').length;
  let pB: number | null = null;
  let pU: number | null = null;
  let lastTx: `0x${string}` = '0x';
  let i = 0;
  const gaps: number[] = [];
  let max = { ts: 0, basePriceE8: 0, uniPriceE8: 0, gapBps: -1, tradeTx: '0x' as `0x${string}` };
  for (let s = fromSec; s < toSec; s++) {
    while (i < sorted.length && sorted[i].ts <= s) {
      const t = sorted[i++];
      if (t.chain === 'base') pB = t.postPriceE8;
      else pU = t.postPriceE8;
      lastTx = t.tx;
    }
    if (pB === null || pU === null) continue;
    const g = (Math.abs(pB - pU) / ((pB + pU) / 2)) * 1e4;
    gaps.push(g);
    if (g > max.gapBps) max = { ts: s, basePriceE8: pB, uniPriceE8: pU, gapBps: g, tradeTx: lastTx };
  }
  if (gaps.length === 0) throw new Error('realGap: no second with prices on both chains');
  const sortedG = [...gaps].sort((a, b) => a - b);
  const p95 = sortedG[Math.min(sortedG.length - 1, Math.ceil(0.95 * sortedG.length) - 1)];
  return { twGapBps: gaps.reduce((a, b) => a + b, 0) / gaps.length, p95GapBps: p95, maxGap: max, nBase, nUni };
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const dataDir = join(root, 'data');
  const name = readdirSync(dataDir).filter((f) => /^tape-.*\.json$/.test(f) && !f.endsWith('.meta.json')).sort().pop();
  if (!name) throw new Error('no tape file in data/ - run the fetch first');
  const raw = readFileSync(join(dataDir, name), 'utf8');
  const tapeSha256 = createHash('sha256').update(raw.split('\r\n').join('\n')).digest('hex');
  const tape = TapeFile.parse(JSON.parse(raw));
  const stats = computeGap(tape.trades, tape.window.fromSec, tape.window.toSec);
  let gitSha = 'unknown';
  try { gitSha = execSync('git rev-parse HEAD', { cwd: root }).toString().trim(); } catch { /* not a checkout */ }
  const out = RealGapResult.parse({
    schema: 'gemel.realgap/1',
    generatedAt: new Date().toISOString(),
    gitSha,
    inputs: {
      tape: `data/${name}`,
      tapeSha256,
      gitShaMeaning: 'code version that produced this file',
      definition: '|pBase - pUni| / mean, per second, bps; each chain uses its last print, and the Base v3 and v4 pools share one last-print series',
    },
    window: tape.window,
    ...stats,
  });
  mkdirSync(join(root, 'results'), { recursive: true });
  writeFileSync(join(root, 'results', 'real-gap.json'), JSON.stringify(out, null, 2) + '\n');
  console.log(`real-gap: tw ${out.twGapBps.toFixed(2)} bps, p95 ${out.p95GapBps.toFixed(2)} bps, max ${out.maxGap.gapBps.toFixed(2)} bps @${out.maxGap.ts}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
