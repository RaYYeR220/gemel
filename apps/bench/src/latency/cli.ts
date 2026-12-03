// Full-loop latency on the live deployment.
//
//   pnpm bench:latency --pilot        10 orders (every path once), then lREACT per order and the full-run estimate
//   pnpm bench:latency                the full schedule (scenario.ts), then results/latency.json and docs/latency.md
//   pnpm bench:latency --summarize    no sends: re-trace pending or incomplete orders and rewrite the result
//   add --pilot to --summarize to rewrite the pilot's result; --floor <lREACT> sets the stop floor (default 3)
//
// Signs with GEMEL_BENCH_KEY. Reads go to the public read endpoints, swaps to the send endpoints (chains.ts).
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, erc20Abi, formatEther, formatUnits, http, parseEther, type PublicClient } from 'viem';
import {
  CHAINS,
  LatencyResult,
  createGemel,
  readRpcUrl,
  sendRpcUrl,
  type ChainKey,
  type Gemel,
  type GemelStatus,
  type MoveTrace,
} from '@gemel/sdk';
import { loadAccount } from '../keys.ts';
import { appendRow, readRows, type OrderRow } from './rows.ts';
import { RcFloorReached, SLIPPAGE_BPS, runScenario, type LatencyClient } from './runner.ts';
import { FULL, PILOT, SIZES, buildPilot, buildScenario } from './scenario.ts';
import { PATHS, summarize, type SummaryMeta } from './summary.ts';
import { renderLatencyDoc } from './render.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CHAIN_KEYS: readonly ChainKey[] = ['base', 'unichain'];
const POLL_MS = 500;
const WATCH_TIMEOUT_MS = 120_000;
const LREACT = 10n ** 18n;

const args = process.argv.slice(2);
const pilot = args.includes('--pilot');
const summarizeOnly = args.includes('--summarize');
const floorArg = args.indexOf('--floor');
const floorWei = floorArg >= 0 ? parseEther(args[floorArg + 1]) : 3n * LREACT;
const intArg = (name: string): number | undefined => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const n = Number(args[i + 1]);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} takes a whole number`);
  return n;
};
// --solo <n> sizes phase A to a budget; --check-every <n> reads the clearing contract that often (default 20 orders).
const soloArg = intArg('--solo');
const checkEvery = intArg('--check-every');
const fullCfg = soloArg === undefined ? FULL : { ...FULL, solo: { ...FULL.solo, count: soloArg } };

const paths = pilot
  ? { jsonl: 'results/raw/latency-pilot.jsonl', lreact: 'results/raw/latency-pilot-lreact.json', out: 'results/latency-pilot.json', doc: null }
  : { jsonl: 'results/raw/latency-orders.jsonl', lreact: 'results/raw/latency-lreact.json', out: 'results/latency.json', doc: 'docs/latency.md' };
const at = (p: string) => join(root, p);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const origin = (u: string) => new URL(u).origin;
const lreact = (wei: bigint) => Number(formatEther(wei));

interface LreactRecord {
  startWei: string;
  endWei: string;
  orders: number;
  /** The floor the run stopped at; a summary reports this one, not its own `--floor`. */
  floorWei?: string;
}

function gitSha(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
  } catch {
    return 'unknown';
  }
}

/** Waits until the clearing contract has nothing open, resting or unacknowledged and its balance stops moving. */
async function idleBalance(gemel: Gemel): Promise<GemelStatus> {
  const t0 = Date.now();
  let last: bigint | undefined;
  for (;;) {
    const s = await gemel.status();
    const busy = s.rc.openCount > 0n || s.rc.restingCount > 0n || s.rc.outboxLive > 0n || s.rc.cronActive;
    if (!busy && last === s.rc.balance) return s;
    last = busy ? undefined : s.rc.balance;
    if (Date.now() - t0 > 300_000) {
      console.log('clearing contract still busy after 5 min; reading its balance as it stands');
      return s;
    }
    await sleep(busy ? 4_000 : 10_000);
  }
}

async function preflight(gemel: Gemel, plan: ReturnType<typeof buildScenario>) {
  for (const chain of CHAIN_KEYS) {
    const sent = await gemel.ensureApprovals(chain);
    if (sent.length) console.log(`${chain}: ${sent.length} approvals sent`);
  }
  const trader = gemel.address!;
  for (const chain of CHAIN_KEYS) {
    const pc = createPublicClient({ chain: CHAINS[chain], transport: http(readRpcUrl(chain)) });
    const d = gemel.deployment.chains[chain];
    const [eth, usdc, geth] = await Promise.all([
      pc.getBalance({ address: trader }),
      pc.readContract({ address: d.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [trader] }),
      pc.readContract({ address: d.gEth, abi: erc20Abi, functionName: 'balanceOf', args: [trader] }),
    ]);
    console.log(`${chain}: trader ${formatEther(eth)} ETH, ${formatUnits(usdc, 6)} USDC, ${formatEther(geth)} gETH`);
    // Enough for the largest group on this chain to be in flight at once, twice over.
    const most = (side: 'buy' | 'sell') => {
      const per = new Map<string, number>();
      for (const o of plan) if (o.chain === chain && o.side === side) per.set(o.group ?? o.key, (per.get(o.group ?? o.key) ?? 0) + 1);
      return Math.max(0, ...per.values());
    };
    const needUsdc = SIZES.buy * BigInt(2 * most('buy'));
    const needGeth = SIZES.sell * BigInt(2 * most('sell'));
    if (usdc < needUsdc || geth < needGeth || eth < parseEther('0.0003')) {
      throw new Error(`${chain}: the trader needs at least ${formatUnits(needUsdc, 6)} USDC, ${formatEther(needGeth)} gETH and 0.0003 ETH`);
    }
  }
}

function latencyClient(gemel: Gemel): LatencyClient {
  const send = Object.fromEntries(
    CHAIN_KEYS.map((c) => [c, createPublicClient({ chain: CHAINS[c], transport: http(sendRpcUrl(c)) }) as PublicClient]),
  ) as Record<ChainKey, PublicClient>;
  return {
    status: () => gemel.status(),
    quote: (intent) => gemel.quote(intent),
    signSwap: (p, nonce) => gemel.signSwap(p, nonce),
    sendSigned: (chain, raw, sentAtMs) => gemel.sendSigned(chain, raw, sentAtMs),
    watchFill: (chain, orderId, opts) => gemel.watchFill(chain, orderId, opts),
    pendingNonce: (chain) => send[chain].getTransactionCount({ address: gemel.address!, blockTag: 'pending' }),
  };
}

async function run(gemel: Gemel) {
  // Sized for the checks; the schedule itself starts once approvals and the idle check are done.
  await preflight(gemel, pilot ? buildPilot(0) : buildScenario(0, fullCfg));
  const before = await idleBalance(gemel);
  const plan = pilot ? buildPilot(Date.now()) : buildScenario(Date.now(), fullCfg);
  console.log(`clearing contract ${formatEther(before.rc.balance)} lREACT, debt ${before.rc.debt}; ${plan.length} orders planned`);
  let stopped: unknown;
  try {
    const report = await runScenario(latencyClient(gemel), plan, {
      pilot,
      jsonl: at(paths.jsonl),
      rcFloorWei: floorWei,
      ...(checkEvery ? { checkEvery } : {}),
      watch: { timeoutMs: WATCH_TIMEOUT_MS, pollMs: POLL_MS },
      log: (l) => console.log(l),
    });
    console.log(`sent ${report.sent}, skipped ${report.skipped} already recorded`);
  } catch (e) {
    if (!(e instanceof RcFloorReached)) throw e;
    stopped = e;
    console.log(e.message);
  }
  const after = await idleBalance(gemel);
  const placed = readRows(at(paths.jsonl)).filter((r) => r.orderId !== undefined).length;
  const prev: LreactRecord | undefined = existsSync(at(paths.lreact)) ? JSON.parse(readFileSync(at(paths.lreact), 'utf8')) : undefined;
  // A resumed run keeps the first start balance.
  const rec: LreactRecord = {
    startWei: prev?.startWei ?? before.rc.balance.toString(),
    endWei: after.rc.balance.toString(),
    orders: placed,
    floorWei: floorWei.toString(),
  };
  writeFileSync(at(paths.lreact), JSON.stringify(rec, null, 2) + '\n');
  const spent = BigInt(rec.startWei) - BigInt(rec.endWei);
  const per = placed ? lreact(spent) / placed : 0;
  console.log(`lREACT: ${formatEther(BigInt(rec.startWei))} → ${formatEther(after.rc.balance)}, spent ${formatEther(spent)} over ${placed} orders = ${per.toFixed(4)} per order`);
  if (pilot) {
    const full = buildScenario(0, fullCfg).length;
    console.log(`full run (${full} orders) at this rate: ${(per * full).toFixed(2)} lREACT; the clearing contract holds ${formatEther(after.rc.balance)}`);
  }
  if (stopped) throw stopped;
}

/**
 * What one Lasna block is in time over the run: header timestamps of every block from the first order seen to the last
 * batch cleared, fetched in JSON-RPC batches of 50. Header times are whole seconds and trail the origin chains, so they
 * serve this interval only, never a latency.
 */
async function lasnaInterval(from: bigint, to: bigint): Promise<SummaryMeta['lasnaBlockSec']> {
  if (to <= from) return undefined;
  const lasna = createPublicClient({ chain: CHAINS.lasna, transport: http(readRpcUrl('lasna'), { batch: { batchSize: 50 } }) });
  const ts: number[] = [];
  for (let b = from; b <= to; b += 50n) {
    const last = b + 49n < to ? b + 49n : to;
    const blocks = await Promise.all(Array.from({ length: Number(last - b) + 1 }, (_, i) => lasna.getBlock({ blockNumber: b + BigInt(i) })));
    ts.push(...blocks.map((x) => Number(x.timestamp)));
  }
  const gaps = ts.slice(1).map((t, i) => t - ts[i]).sort((a, b) => a - b);
  return {
    fromBlock: Number(from),
    toBlock: Number(to),
    intervals: gaps.length,
    medianSec: gaps[Math.ceil(gaps.length / 2) - 1],
    meanSec: Math.round(((ts[ts.length - 1] - ts[0]) / gaps.length) * 1000) / 1000,
  };
}

/** Re-traces orders left pending or incomplete; a new line replaces the old one for that key. */
async function retrace(gemel: Gemel, rows: OrderRow[]): Promise<OrderRow[]> {
  const out: OrderRow[] = [];
  for (const r of rows) {
    const open = r.orderId !== undefined && (r.outcome === 'pending' || r.trace?.incomplete);
    if (!open) {
      out.push(r);
      continue;
    }
    const t = await gemel.traceOrder(r.chain, r.orderId!);
    if (r.trace?.observedAtMs !== undefined && t.outcome === r.trace.outcome) t.observedAtMs = r.trace.observedAtMs;
    const next: OrderRow = { ...r, outcome: t.outcome, trace: t, retrace: true };
    appendRow(at(paths.jsonl), next);
    console.log(`re-traced ${r.key}: ${t.outcome}${t.incomplete ? ' (incomplete)' : ''}`);
    out.push(next);
  }
  return out;
}

const METHOD = [
  'Every sample is one live order on the testnet deployment: a market swap through the Universal Router into the Gemel hook on Base Sepolia or Unichain Sepolia, recorded by the clearing contract on Reactive Lasna (OrderSeen), cleared in a batch (BatchCleared) and paid by a settlement on its own chain.',
  "Latency is the settle block's timestamp minus the origin block's timestamp, both on the order's own chain: Base blocks carry timestampMs (200 ms blocks), Unichain blocks whole seconds (1 s resolution). Lasna timestamps never enter a number; the Reactive legs are counted in Lasna blocks.",
  'Only complete fills are samples: refunded, reclaimed, stuck, pending and incompletely traced orders, and swaps that never placed an order, are counted and listed separately.',
  'The path comes from the batch that paid the order, not from how it was sent: netted means the same clearing also paid the other chain.',
  'Orders were sent as solo orders alternating chains, as Base/Unichain pairs of opposite sides timed so both origin blocks seal together (Unichain 50 ms after a second boundary, Base 700 ms later), and as bursts on both chains with the same timing; sides alternate everywhere so the trader recirculates inventory. Every order is a market order protected by a minimum fill under its own quote.',
  'There is no inventory-drain phase: the moves reported are the ones the clearing contract made on its own during the run. The pilot orders that sized the run are not among the samples.',
  'Percentiles are nearest rank; p99 is given from 100 samples up.',
  `Client time is the local clock from handing the signed swap to the RPC until polling the hook (every ${POLL_MS} ms) saw it paid, so it includes the RPC round trips and up to one polling interval.`,
].join(' ');

const CONTEXT = {
  keeper: {
    ms: 784,
    source:
      'Kairos, Reactive Omni buildathon (dorahacks.io/buidl/51561): a polling keeper, measured by another team with a different method, not on this setup',
  },
  legacyBlockSec: 7,
  text: [
    'A keeper that polls one chain and acts on it is faster on raw latency.',
    'Gemel does not claim to beat it: what it measures is the full loop across two chains, where orders placed on Base and on Unichain clear in one batch at one price and are paid on their own chains, with no off-chain process.',
    'On legacy Reactive, with blocks about 7 s apart, every batch interval would add at least 6 s to the loop measured here.',
  ].join(' '),
};

async function summarizeAll(gemel: Gemel) {
  const rows = await retrace(gemel, readRows(at(paths.jsonl)));
  if (rows.length === 0) throw new Error(`no orders recorded in ${paths.jsonl}`);
  const s = await gemel.status();
  const seen = rows.flatMap((r) => (r.trace?.seen ? [r.trace.seen.lasnaBlock] : []));
  const cleared = rows.flatMap((r) => (r.trace?.batch ? [r.trace.batch.lasnaBlock] : []));
  let moves: MoveTrace[] = [];
  let lasnaBlockSec: SummaryMeta['lasnaBlockSec'];
  if (seen.length) {
    const lo = seen.reduce((a, b) => (a < b ? a : b));
    const hi = [...cleared, ...seen].reduce((a, b) => (a > b ? a : b)) + 300n;
    moves = (await gemel.inventoryMoves(20)).filter((m) => m.requestedLasnaBlock >= lo && m.requestedLasnaBlock <= hi);
    lasnaBlockSec = await lasnaInterval(lo, hi - 300n);
  }
  const lr: LreactRecord | undefined = existsSync(at(paths.lreact)) ? JSON.parse(readFileSync(at(paths.lreact), 'utf8')) : undefined;
  const pilotLr: LreactRecord | undefined =
    !pilot && existsSync(at('results/raw/latency-pilot-lreact.json'))
      ? JSON.parse(readFileSync(at('results/raw/latency-pilot-lreact.json'), 'utf8'))
      : undefined;
  const spentOf = (r: LreactRecord) => BigInt(r.startWei) - BigInt(r.endWei);
  const raw = readFileSync(at(paths.jsonl), 'utf8');
  const d = gemel.deployment;
  const meta: SummaryMeta = {
    generatedAt: new Date().toISOString(),
    gitSha: gitSha(),
    inputs: {
      gitShaMeaning: 'code version that wrote this file',
      orders: paths.jsonl,
      ordersSha256: createHash('sha256').update(raw.split('\r\n').join('\n')).digest('hex'),
      script: relative(root, fileURLToPath(import.meta.url)).split('\\').join('/'),
      pilot,
      scenario: pilot ? PILOT : fullCfg,
      planned: (pilot ? buildPilot(0) : buildScenario(0, fullCfg)).length,
      watchTimeoutMs: WATCH_TIMEOUT_MS,
      rcFloorLreact: formatEther(lr?.floorWei ? BigInt(lr.floorWei) : floorWei),
      checkEvery: checkEvery ?? 20,
      sizes: { buy: SIZES.buy.toString(), sell: SIZES.sell.toString() },
      slippageBps: SLIPPAGE_BPS,
      marketOrders: true,
      trader: gemel.address,
      deployment: { rc: d.lasna.rc, base: d.chains.base.hook, unichain: d.chains.unichain.hook },
      rpc: Object.fromEntries(CHAIN_KEYS.flatMap((c) => [[c, origin(readRpcUrl(c))], [`${c}Send`, origin(sendRpcUrl(c))]]).concat([['lasna', origin(readRpcUrl('lasna'))]])),
    },
    instance: d.instance,
    batchBlocks: s.rc.batchBlocks,
    pollMs: POLL_MS,
    lreact: {
      startWei: lr?.startWei ?? '0',
      endWei: lr?.endWei ?? '0',
      spentWei: lr ? spentOf(lr).toString() : '0',
      orders: lr?.orders ?? 0,
      perOrder: lr && lr.orders ? lreact(spentOf(lr)) / lr.orders : null,
      pilot: pilotLr
        ? { orders: pilotLr.orders, spentWei: spentOf(pilotLr).toString(), perOrder: pilotLr.orders ? lreact(spentOf(pilotLr)) / pilotLr.orders : null }
        : null,
    },
    method: METHOD,
    ...(lasnaBlockSec ? { lasnaBlockSec } : {}),
    context: CONTEXT,
  };
  const result = LatencyResult.parse(summarize(rows, moves, meta));
  mkdirSync(dirname(at(paths.out)), { recursive: true });
  writeFileSync(at(paths.out), JSON.stringify(result, null, 2) + '\n');
  console.log(`${paths.out}: ${result.n} samples of ${result.sent} orders sent`);
  console.log('path              n    p50     p95     p99     min     max   res');
  for (const p of PATHS) {
    const x = result.paths[p];
    const f = (v: number | null) => (v === null ? '-' : `${v}`).padStart(7);
    console.log(`${p.padEnd(16)} ${String(x.n).padStart(3)} ${f(x.p50Ms)} ${f(x.p95Ms)} ${f(x.p99Ms)} ${f(x.minMs)} ${f(x.maxMs)} ${String(x.resolutionMs).padStart(5)}`);
  }
  console.log(`outcomes ${JSON.stringify(result.outcomes)}, incomplete ${result.incomplete}, not placed ${JSON.stringify(result.notPlaced)}`);
  console.log(`pairs ${JSON.stringify(result.pairs)}; bursts ${JSON.stringify(result.bursts)}`);
  console.log(`client p50 ${result.client.p50Ms} ms, p95 ${result.client.p95Ms} ms; Lasna seen→clear blocks ${JSON.stringify(result.lasna.seenToClearBlocks)}`);
  if (paths.doc) {
    mkdirSync(dirname(at(paths.doc)), { recursive: true });
    writeFileSync(at(paths.doc), renderLatencyDoc(result, { resultPath: paths.out, script: 'apps/bench/src/latency/cli.ts' }));
    console.log(`${paths.doc} rendered`);
  }
}

async function main() {
  const gemel = createGemel({ account: loadAccount('GEMEL_BENCH_KEY') });
  if (!summarizeOnly) await run(gemel);
  await summarizeAll(gemel);
}

main().catch((e) => {
  console.error(e instanceof Error ? `${e.name}: ${e.message}` : e);
  process.exit(1);
});
