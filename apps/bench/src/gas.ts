// Gas figures for "one clearing per reaction": what the Gas tests measure, and what the live worst batch used.
//
//   pnpm --filter @gemel/bench exec tsx src/gas.ts [--from results/raw/gas-forge.json]
//
// Runs `forge test --match-contract Gas -vv --json` in contracts/ (or reads a captured copy), takes every figure the
// tests log, then reads batch 18 of the current deployment live: its BatchCleared reaction on Lasna and its two settle
// callbacks on Base and Unichain. A figure that cannot be read is recorded as unavailable with the reason.
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPublicClient, http, parseEventLogs, type Hex } from 'viem';
import { CHAINS, GasResult, gemelClearingAbi, type GasFigure, type GasLive } from '@gemel/sdk';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Reactive's per-reaction gas cap. */
export const CAP = 900_000;
/** The budget the Gas tests assert (Gas.t.sol `BUDGET`). */
export const BUDGET = 750_000;
export const FORGE_COMMAND = 'forge test --match-contract Gas -vv --json';

/** Batch 18 of the v2 deployment (contracts/deployments/spike.md, "The fullest clearing"): 14 orders in one clearing. */
export const LIVE = {
  deployment: 'v2 (commit 0762492)',
  batchId: 18,
  clearing: '0x8de33e629ed8f323fc896cab1dd3911a5d0510a169310989b51d0dfcd7fbc6b6' as Hex,
  settles: [
    { chain: 'base', what: 'Base settle callback, 12 items', tx: '0x1c95db6476225ed036d1362362209ef3969cc77c405836cc632a9c361748b39a' as Hex },
    { chain: 'unichain', what: 'Unichain settle callback, 2 items', tx: '0xe55d77a8186de416979861452c5a03eff63d3c95dd7b06121a35844e56ecbbb8' as Hex },
  ],
} as const;

interface ForgeTest {
  status?: string;
  decoded_logs?: string[];
}
type ForgeJson = Record<string, { test_results?: Record<string, ForgeTest> }>;

/** Every `label: gas` line the Gas tests log, with the test that logged it; plus pass counts. */
export function parseGas(json: unknown): { tests: number; passed: number; figures: GasFigure[] } {
  const figures: GasFigure[] = [];
  let tests = 0;
  let passed = 0;
  for (const [suite, s] of Object.entries(json as ForgeJson)) {
    if (!/GasTest\b|Gas\.t\.sol/.test(suite)) continue;
    for (const [name, t] of Object.entries(s.test_results ?? {})) {
      tests++;
      if ((t.status ?? '').toLowerCase() === 'success') passed++;
      for (const line of t.decoded_logs ?? []) {
        const m = /^(.*): (\d+)$/.exec(line.trim());
        // Only the gas lines: "(a) ..." shapes and "heaviest: ..."; a test may also dump state on a failure path.
        if (!m || !/^(\([a-e]'?\) |heaviest: )/.test(m[1]!)) continue;
        figures.push({ test: name.replace(/\(\)$/, ''), label: m[1]!, gas: Number(m[2]) });
      }
    }
  }
  return { tests, passed, figures };
}

function pick(figures: GasFigure[], re: RegExp, what: string, pickMax = true): GasFigure {
  const hits = figures.filter((f) => re.test(f.label));
  if (!hits.length) throw new Error(`the Gas tests logged no figure for ${what}`);
  return hits.reduce((a, b) => ((pickMax ? b.gas > a.gas : b.gas < a.gas) ? b : a));
}

export function harnessOf(json: unknown) {
  const { tests, passed, figures } = parseGas(json);
  return {
    command: FORGE_COMMAND,
    budget: BUDGET,
    tests,
    passed,
    figures,
    worstClearing: pick(figures, /^\((a|a'|b|c)\) /, 'a clearing'),
    deficitVariant: pick(figures, /^\(b\) /, 'the deficit variant'),
    heaviestOpsJob: pick(figures, /^\(e\) heaviest /, 'the heaviest ops job'),
    heaviestLoopReaction: pick(figures, /^heaviest: /, 'the heaviest loop reaction'),
    resendSettlements: pick(figures, /^\(d\) /, 'the resend step'),
  };
}

const rpcOf = (c: 'lasna' | 'base' | 'unichain') => CHAINS[c].rpcUrls.default.http[0]!;
const clientOf = (c: 'lasna' | 'base' | 'unichain') => createPublicClient({ transport: http(rpcOf(c)) });
const msg = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]! : String(e)).slice(0, 200);

async function receiptFigure(chain: 'lasna' | 'base' | 'unichain', what: string, tx: Hex): Promise<GasLive> {
  try {
    const r = await clientOf(chain).getTransactionReceipt({ hash: tx });
    if (r.status !== 'success') return { available: false, what, chain, tx, reason: `the transaction's receipt has status ${r.status}` };
    return { available: true, what, chain, tx, block: Number(r.blockNumber), gasUsed: Number(r.gasUsed) };
  } catch (e) {
    return { available: false, what, chain, tx, reason: `receipt not readable from ${new URL(rpcOf(chain)).origin}: ${msg(e)}` };
  }
}

/** Batch 18's BatchCleared on the clearing contract: its order counts, read from the event in the receipt. */
async function batchCounts(): Promise<{ filled: number; waiting: number } | string> {
  try {
    const rc = (JSON.parse(readFileSync(join(root, 'contracts/deployments/lasna.json'), 'utf8')) as { rc: string }).rc.toLowerCase();
    const r = await clientOf('lasna').getTransactionReceipt({ hash: LIVE.clearing });
    const logs = parseEventLogs({ abi: gemelClearingAbi, eventName: 'BatchCleared', logs: r.logs }).filter((l) => l.address.toLowerCase() === rc);
    const ev = logs.find((l) => Number((l.args as { batchId: bigint }).batchId) === LIVE.batchId);
    if (!ev) return `the receipt has no BatchCleared for batch ${LIVE.batchId} from the clearing contract ${rc}`;
    const a = ev.args as unknown as { filled: bigint | number; waiting: bigint | number };
    return { filled: Number(a.filled), waiting: Number(a.waiting) };
  } catch (e) {
    return `receipt not readable: ${msg(e)}`;
  }
}

function gitSha(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
  } catch {
    return 'unknown';
  }
}

export async function main(argv: string[]): Promise<number> {
  const i = argv.indexOf('--from');
  let raw: string;
  if (i >= 0) raw = readFileSync(join(root, argv[i + 1]!), 'utf8');
  else {
    raw = execSync(FORGE_COMMAND, { cwd: join(root, 'contracts'), maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    mkdirSync(join(root, 'results/raw'), { recursive: true });
    writeFileSync(join(root, 'results/raw/gas-forge.json'), raw);
  }
  const harness = harnessOf(JSON.parse(raw));
  if (harness.passed !== harness.tests) throw new Error(`${harness.tests - harness.passed} Gas test(s) failed; no figures written`);

  const clearing = await receiptFigure('lasna', `batch ${LIVE.batchId} clearing reaction (BatchCleared)`, LIVE.clearing);
  const settles = await Promise.all(LIVE.settles.map((s) => receiptFigure(s.chain, s.what, s.tx)));
  const counts = await batchCounts();
  const notes = [
    'Harness figures are gas of whole transactions in a Foundry test (intrinsic gas included, contracts cold) against a system contract that charges per callback request as Lasna does; each shape is the heaviest job a tick can be asked to do.',
    'The live figure is the gasUsed of the batch-18 clearing reaction receipt on Lasna, read now; batch 18 is the fullest clearing the v2 deployment has seen (10 queued plus 4 resting orders), placed on purpose (contracts/deployments/spike.md, "The fullest clearing"). It is the worst batch so far, not the worst possible one.',
    'Settle callbacks run on Base and Unichain under their own gas limits, not Reactive\'s cap; their gasUsed is read from the receipts.',
    ...(typeof counts === 'string' ? [`Order counts for batch ${LIVE.batchId} unavailable: ${counts}`] : []),
  ];
  const result = GasResult.parse({
    schema: 'gemel.gas/1',
    generatedAt: new Date().toISOString(),
    gitSha: gitSha(),
    gitShaMeaning: 'code version that wrote this file; the Gas tests ran against the contracts at this commit, the live transactions are of the v2 deployment',
    cap: CAP,
    harness,
    live: {
      deployment: LIVE.deployment,
      batchId: LIVE.batchId,
      filled: typeof counts === 'string' ? 0 : counts.filled,
      waiting: typeof counts === 'string' ? 0 : counts.waiting,
      clearing,
      settles,
    },
    notes,
  });
  if (!existsSync(join(root, 'results'))) mkdirSync(join(root, 'results'));
  writeFileSync(join(root, 'results/gas.json'), `${JSON.stringify(result, null, 2)}\n`);
  console.log(`harness worst ${harness.worstClearing.gas} (${harness.worstClearing.label}); live clearing ${clearing.available ? clearing.gasUsed : `unavailable: ${clearing.reason}`}; batch ${LIVE.batchId}: ${typeof counts === 'string' ? counts : `${counts.filled} filled, ${counts.waiting} waiting`}`);
  return typeof counts === 'string' || !clearing.available ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
