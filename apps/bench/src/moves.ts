// Live inventory moves: drain one chain's gETH and the other's USDC without moving the curve, then record what the
// clearing contract does about it.
//
//   pnpm --filter @gemel/bench exec tsx src/moves.ts
//
// Netted pairs: Unichain BUYS of gETH (paid in USDC by GEMEL_DEPLOYER_KEY) sealed in the same block window as Base
// SELLS of gETH (from GEMEL_BENCH_KEY). Both orders of a pair clear in one batch at one price, so the reserves barely
// move, while custody shifts: Unichain pays out gETH and takes in USDC, Base takes in gETH and pays out USDC. When
// Unichain's gETH or Base's USDC falls below the watermark (a quarter of the asset across both chains) the clearing
// contract moves inventory: gETH by teleport (Base to Unichain), USDC by CCTP v2 fast with forwarding (Unichain to Base).
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, erc20Abi, formatEther, formatUnits, http, parseEventLogs, type PublicClient } from 'viem';
import {
  CHAINS,
  FEE_PIPS,
  MovesResult,
  Q96,
  createGemel,
  gemelClearingAbi,
  gemelHookAbi,
  readRpcUrl,
  sendRpcUrl,
  type ChainKey,
  type Gemel,
  type GemelStatus,
  type Hex,
  type MoveRecord,
  type MoveTrace,
  type OrderTrace,
} from '@gemel/sdk';
import { loadAccount } from './keys.ts';
import { BASE_AFTER_UNICHAIN_MS, UNICHAIN_OFFSET_MS, type ScheduledOrder } from './latency/scenario.ts';
import { readRows } from './latency/rows.ts';
import { RcFloorReached, runScenario, type LatencyClient } from './latency/runner.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CHAIN_KEYS: readonly ChainKey[] = ['base', 'unichain'];
const LREACT = 10n ** 18n;
/** One order is at most this much USDC, so every pair nets inside one batch. */
export const MAX_CHUNK = 1_000_000n;
/** Margin over the smallest drain that crosses the watermark. */
export const MARGIN_PCT = 10n;
const PAIR_GAP_MS = 3_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface DrainInput {
  /** Hook custody per chain, as the clearing contract books it. */
  custody: Record<ChainKey, { base: bigint; quote: bigint }>;
  midPriceX96: bigint;
  feePips?: number;
  maxChunk?: bigint;
  marginPct?: bigint;
}

export interface DrainPlan {
  /** Unichain buys, Base sells, one of each per chunk. */
  chunks: number;
  buyUsdc: bigint;
  sellGeth: bigint;
  totalUsdc: bigint;
  totalGeth: bigint;
  /** The two watermarks and what each chain holds after the drain. */
  gEth: { total: bigint; watermark: bigint; unichainBefore: bigint; unichainAfter: bigint; needed: bigint };
  usdc: { total: bigint; watermark: bigint; baseBefore: bigint; baseAfter: bigint; needed: bigint };
}

/**
 * The smallest drain, plus a margin, that takes Unichain's gETH and Base's USDC below the watermark: a chain is below it
 * while `custody x 4 < total`. A chunk of USDC bought on Unichain takes `chunk / price` gETH out of its custody (less the
 * fee); the matching Base sell of equal value takes `chunk` USDC out of Base's (less the fee). Returns undefined when
 * both chains are already below.
 */
export function planDrain(i: DrainInput): DrainPlan | undefined {
  const fee = BigInt(i.feePips ?? FEE_PIPS);
  const maxChunk = i.maxChunk ?? MAX_CHUNK;
  const margin = i.marginPct ?? MARGIN_PCT;
  const totalG = i.custody.base.base + i.custody.unichain.base;
  const totalQ = i.custody.base.quote + i.custody.unichain.quote;
  const wmG = totalG / 4n;
  const wmQ = totalQ / 4n;
  // Strictly below: custody x 4 < total.
  const needG = i.custody.unichain.base * 4n < totalG ? 0n : i.custody.unichain.base - wmG + 1n;
  const needQ = i.custody.base.quote * 4n < totalQ ? 0n : i.custody.base.quote - wmQ + 1n;
  if (needG === 0n && needQ === 0n) return undefined;
  // USDC of value that moves needG gETH (resp. needQ USDC) out of custody after the fee.
  const net = 1_000_000n - fee;
  const usdcForG = (((needG * i.midPriceX96) / Q96) * 1_000_000n) / net;
  const usdcForQ = (needQ * 1_000_000n) / net;
  const need = (usdcForG > usdcForQ ? usdcForG : usdcForQ) * (100n + margin) / 100n;
  const chunks = Number((need + maxChunk - 1n) / maxChunk);
  // Round the chunk up to 0.01 USDC.
  const step = 10_000n;
  const buyUsdc = ((need + BigInt(chunks) - 1n) / BigInt(chunks) + step - 1n) / step * step;
  const sellGeth = (buyUsdc * Q96) / i.midPriceX96;
  const totalUsdc = buyUsdc * BigInt(chunks);
  const drainedG = (((totalUsdc * Q96) / i.midPriceX96) * net) / 1_000_000n;
  const drainedQ = (totalUsdc * net) / 1_000_000n;
  return {
    chunks,
    buyUsdc,
    sellGeth,
    totalUsdc,
    totalGeth: sellGeth * BigInt(chunks),
    gEth: { total: totalG, watermark: wmG, unichainBefore: i.custody.unichain.base, unichainAfter: i.custody.unichain.base - drainedG, needed: needG },
    usdc: { total: totalQ, watermark: wmQ, baseBefore: i.custody.base.quote, baseAfter: i.custody.base.quote - drainedQ, needed: needQ },
  };
}

/** The pairs as a schedule: Unichain buy at a second boundary, the Base sell 700 ms later, `gapMs` between pairs. */
export function drainSchedule(plan: DrainPlan, nowMs: number, gapMs = PAIR_GAP_MS): ScheduledOrder[] {
  const out: ScheduledOrder[] = [];
  let t = nowMs + 6_000;
  for (let j = 0; j < plan.chunks; j++) {
    const u = Math.ceil((t - UNICHAIN_OFFSET_MS) / 1000) * 1000 + UNICHAIN_OFFSET_MS;
    const group = `drain-${j}`;
    out.push({ key: `${group}-u`, phase: 'D', chain: 'unichain', side: 'buy', amountIn: plan.buyUsdc, atMs: u, group });
    out.push({ key: `${group}-b`, phase: 'D', chain: 'base', side: 'sell', amountIn: plan.sellGeth, atMs: u + BASE_AFTER_UNICHAIN_MS, group });
    t = u + gapMs;
  }
  return out;
}

// ------------------------------------------------------------------ live run

const origin = (u: string) => new URL(u).origin;
const jsonSafe = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

function gitSha(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
  } catch {
    return 'unknown';
  }
}

interface Ctx {
  bench: Gemel;
  deployer: Gemel;
  read: Record<ChainKey | 'lasna', PublicClient>;
}

function composite(c: Ctx): LatencyClient {
  const by: Record<ChainKey, Gemel> = { unichain: c.deployer, base: c.bench };
  return {
    status: () => c.bench.status(),
    quote: (intent) => c.bench.quote(intent),
    signSwap: (p, nonce) => by[p.chain].signSwap(p, nonce),
    sendSigned: (chain, raw, at) => by[chain].sendSigned(chain, raw, at),
    watchFill: (chain, id, opts) => c.bench.watchFill(chain, id, opts),
    pendingNonce: (chain) => c.read[chain].getTransactionCount({ address: by[chain].address!, blockTag: 'pending' }),
  };
}

const decodeTrace = (r: { trace?: OrderTrace }) => r.trace;

async function absorbedUsdc(ctx: Ctx, to: ChainKey, tx: Hex): Promise<bigint | undefined> {
  const receipt = await ctx.read[to].getTransactionReceipt({ hash: tx });
  const hook = ctx.bench.deployment.chains[to].hook.toLowerCase();
  const logs = parseEventLogs({ abi: gemelHookAbi, eventName: 'UsdcAbsorbed', logs: receipt.logs }).filter((l) => l.address.toLowerCase() === hook);
  const amount = (logs[0]?.args as { amount?: bigint } | undefined)?.amount;
  return amount;
}

async function lasnaPlanTx(ctx: Ctx, move: MoveTrace): Promise<Hex> {
  const logs = await ctx.read.lasna.getLogs({
    address: ctx.bench.deployment.lasna.rc,
    event: gemelClearingAbi.find((x) => x.type === 'event' && x.name === 'InventoryMove') as never,
    fromBlock: move.requestedLasnaBlock,
    toBlock: move.requestedLasnaBlock,
  });
  const hit = (logs as unknown as { args: { id: bigint }; transactionHash: Hex }[]).find((l) => l.args.id === move.id);
  if (!hit) throw new Error(`InventoryMove ${move.id} not found at Lasna block ${move.requestedLasnaBlock}`);
  return hit.transactionHash;
}

function recordOf(ctx: Ctx, m: MoveTrace, planTx: Hex, rows: ReturnType<typeof readRows>, absorbed?: bigint): MoveRecord {
  // The settlement that took the receiving chain below the watermark: the latest batch before the plan with an order there.
  const traces = rows.map(decodeTrace).filter((t): t is OrderTrace => !!t && t.chain === m.toChain && !!t.batch && !!t.settle && t.batch.lasnaBlock <= m.requestedLasnaBlock);
  traces.sort((a, b) => Number(b.batch!.lasnaBlock - a.batch!.lasnaBlock));
  const trig = traces[0];
  const fee = m.asset === 'USDC' && absorbed !== undefined && m.amount >= absorbed ? m.amount - absorbed : undefined;
  return {
    kind: m.asset,
    mechanism: m.asset === 'gETH' ? 'teleport' : 'cctp-v2-fast-forwarding',
    from: m.fromChain,
    to: m.toChain,
    id: m.id.toString(),
    amount: m.amount.toString(),
    status: m.status,
    ...(m.outTx ? { outTx: m.outTx } : {}),
    ...(m.inTx ? { inTx: m.inTx } : {}),
    lasnaPlanTx: planTx,
    lasnaPlanBlock: m.requestedLasnaBlock.toString(),
    ...(trig
      ? {
          triggerBatchId: trig.batch!.batchId.toString(),
          triggerBatchBlock: trig.batch!.lasnaBlock.toString(),
          triggerTsMs: trig.settle!.tsMs,
          planLasnaBlocksAfterBatch: Number(m.requestedLasnaBlock - trig.batch!.lasnaBlock),
          ...(m.inTsMs !== undefined ? { triggerToLandMs: m.inTsMs - trig.settle!.tsMs } : {}),
        }
      : {}),
    ...(m.outTsMs !== undefined ? { outTsMs: m.outTsMs } : {}),
    ...(m.inTsMs !== undefined ? { inTsMs: m.inTsMs } : {}),
    ...(m.latencyMs !== undefined ? { burnToLandMs: m.latencyMs } : {}),
    ...(fee !== undefined ? { feeUsdc: fee.toString(), absorbedUsdc: absorbed!.toString() } : {}),
    ...(m.outTsMs !== undefined && m.inTsMs !== undefined
      ? { resolutionMs: { out: m.fromChain === 'base' ? 200 : 1000, in: m.toChain === 'base' ? 200 : 1000 } }
      : {}),
  };
}

export const TRIGGER_DEFINITION =
  `triggerBatchId is the latest batch with an order on the receiving chain cleared before the move was planned; triggerToLandMs counts from that batch's settlement on the receiving chain, so it is an upper bound on trigger to landing (the crossing may have come in an earlier batch). burnToLandMs is the directly observed figure.`;

export const POLICY_RULE =
  'a chain is below the watermark while its custody x 4 < the asset across both chains; a watermark move sends the receiving chain toward its demand share clamped to 37.5% to 62.5%, and with one-sided flow that is the top of the band (62.5%); at least 0.001 gETH or 1 USDC';

export const UNITS = {
  gETH: 'wei (18 dp)',
  USDC: 'raw units (6 dp); 1000000 = 1 USDC',
  lREACT: 'wei (18 dp)',
  ms: 'milliseconds of origin-chain block time',
  amount: 'smallest units of the moved asset',
  feeUsdc: 'raw USDC units (6 dp)',
};

export const CAVEATS = [
  'The Lasna acknowledgement reactions (the clearing contract hearing TeleportedOut/TeleportedIn/UsdcBridgedOut/UsdcAbsorbed) are not recorded; only the Lasna plan transaction of each move is.',
  `burnToLandMs spans two chains' block clocks (Base blocks carry 200 ms time, Unichain 1 s), so it carries each side's resolution (resolutionMs) and any clock offset between the chains.`,
  `triggerToLandMs uses the receiving chain's clock only (burn and trigger are both read against the landing chain's block times).`,
];

/** Rewrites the framing fields of an existing result without sending anything. */
function patchResult(): number {
  const path = join(root, 'results/moves.json');
  const r = JSON.parse(readFileSync(path, 'utf8'));
  r.policy.plan.rule = POLICY_RULE;
  r.triggerDefinition = TRIGGER_DEFINITION;
  r.units = UNITS;
  r.notes = [...r.notes.filter((n: string) => !CAVEATS.includes(n)), ...CAVEATS];
  r.inputs.gitShaMeaning = 'code version that wrote this file';
  r.inputs.regeneratedFrom = 'rewritten from the recorded run; no transactions sent';
  r.gitSha = gitSha();
  writeFileSync(path, JSON.stringify(MovesResult.parse(r), null, 2) + '\n');
  console.log('results/moves.json patched');
  return 0;
}

export async function main(): Promise<number> {
  if (process.argv.includes('--patch')) return patchResult();
  const bench = createGemel({ account: loadAccount('GEMEL_BENCH_KEY') });
  const deployer = createGemel({ account: loadAccount('GEMEL_DEPLOYER_KEY') });
  const mk = (url: (c: ChainKey | 'lasna') => string) =>
    Object.fromEntries((['base', 'unichain', 'lasna'] as const).map((c) => [c, createPublicClient({ chain: CHAINS[c], transport: http(url(c)) })])) as unknown as Record<ChainKey | 'lasna', PublicClient>;
  const ctx: Ctx = { bench, deployer, read: mk(readRpcUrl) };
  const d = bench.deployment;

  const jsonl = join(root, 'results/raw/moves-orders.jsonl');
  const planPath = join(root, 'results/raw/moves-plan.json');
  const s0: GemelStatus = await bench.status();
  if (s0.rc.debt > 0n || s0.rc.balance < 3n * LREACT) throw new Error(`clearing contract holds ${formatEther(s0.rc.balance)} lREACT, debt ${s0.rc.debt}: not running`);
  const headBefore = await ctx.read.lasna.getBlockNumber();

  // Resuming a run that already sent its orders keeps its plan.
  let plan: DrainPlan | undefined;
  let before: unknown;
  if (existsSync(planPath)) {
    const saved = JSON.parse(readFileSync(planPath, 'utf8'));
    before = saved.before;
    plan = JSON.parse(JSON.stringify(saved.plan), (_k, v) => (typeof v === 'string' && /^\d{6,}$/.test(v) ? BigInt(v) : v));
  }
  const startLasna = existsSync(planPath) ? BigInt(JSON.parse(readFileSync(planPath, 'utf8')).startLasnaBlock) : headBefore;
  const lreactStart = existsSync(planPath) ? BigInt(JSON.parse(readFileSync(planPath, 'utf8')).lreactStartWei) : s0.rc.balance;
  if (!plan) {
    const custody = { base: s0.chains.base.mirror.free, unichain: s0.chains.unichain.mirror.free };
    before = {
      reserves: s0.reserves,
      custody,
      deficit: { base: s0.chains.base.mirror.deficit, unichain: s0.chains.unichain.mirror.deficit },
      midPriceX96: s0.midPriceX96,
      rcBalance: s0.rc.balance,
    };
    plan = planDrain({ custody, midPriceX96: s0.midPriceX96 });
    if (!plan) throw new Error('both chains are already below the watermark: nothing to drain');
    const prior = await bench.inventoryMoves(1);
    if (prior[0] && (prior[0].status === 'requested' || prior[0].status === 'out')) throw new Error(`move ${prior[0].id} is still in flight: not starting`);
    writeFileSync(planPath, JSON.stringify(jsonSafe({ before, plan, startLasnaBlock: headBefore, lreactStartWei: s0.rc.balance }), null, 2) + '\n');
  }
  console.log(`drain: ${plan.chunks} pairs of ${formatUnits(plan.buyUsdc, 6)} USDC on Unichain against ${formatEther(plan.sellGeth)} gETH on Base`);
  console.log(`  gETH on Unichain ${plan.gEth.unichainBefore} -> ${plan.gEth.unichainAfter} (watermark ${plan.gEth.watermark} of ${plan.gEth.total})`);
  console.log(`  USDC on Base ${plan.usdc.baseBefore} -> ${plan.usdc.baseAfter} (watermark ${plan.usdc.watermark} of ${plan.usdc.total})`);
  const estimate = 0.073 * plan.chunks * 2 + 0.6;
  console.log(`  clearing contract ${formatEther(s0.rc.balance)} lREACT; estimate ${estimate.toFixed(2)} for ${plan.chunks * 2} orders and the moves`);
  if (estimate > Number(formatEther(s0.rc.balance)) - 3) throw new Error('the drain does not fit above the 3 lREACT floor');

  // Funds and approvals.
  const needUsdc = plan.totalUsdc + 500_000n;
  const needGeth = plan.totalGeth + plan.sellGeth;
  const [dUsdc, bGeth] = await Promise.all([
    ctx.read.unichain.readContract({ address: d.chains.unichain.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [deployer.address!] }),
    ctx.read.base.readContract({ address: d.chains.base.gEth, abi: erc20Abi, functionName: 'balanceOf', args: [bench.address!] }),
  ]);
  if (dUsdc < needUsdc) throw new Error(`deployer holds ${formatUnits(dUsdc, 6)} USDC on Unichain, needs ${formatUnits(needUsdc, 6)}`);
  if (bGeth < needGeth) throw new Error(`bench holds ${formatEther(bGeth)} gETH on Base, needs ${formatEther(needGeth)}`);
  for (const [g, c] of [[deployer, 'unichain'], [bench, 'base']] as const) {
    const sent = await g.ensureApprovals(c);
    if (sent.length) console.log(`${c}: ${sent.length} approvals sent`);
  }

  const sched = drainSchedule(plan, Date.now());
  let stopped: unknown;
  try {
    await runScenario(composite(ctx), sched, {
      pilot: false,
      jsonl,
      rcFloorWei: 3n * LREACT,
      checkEvery: 4,
      slippageBps: { D: 600 },
      watch: { timeoutMs: 120_000, pollMs: 500 },
      log: (l) => console.log(l),
    });
  } catch (e) {
    if (!(e instanceof RcFloorReached)) throw e;
    stopped = e;
    console.log(e.message);
  }

  // Wait for the moves the drain provokes: both kinds landed or failed, or the wait runs out.
  const t0 = Date.now();
  let moves: MoveTrace[] = [];
  while (Date.now() - t0 < 300_000) {
    moves = (await bench.inventoryMoves(10)).filter((m) => m.requestedLasnaBlock > startLasna).reverse();
    const settled = (k: string) => moves.some((m) => m.asset === k) && moves.filter((m) => m.asset === k).every((m) => m.status === 'in' || m.status === 'failed');
    if (settled('gETH') && settled('USDC')) break;
    console.log(`waiting for moves: ${moves.map((m) => `${m.asset}#${m.id} ${m.status}`).join(', ') || 'none planned yet'}`);
    await sleep(6_000);
  }
  // One more look once everything has landed, so each leg's trace is whole.
  await sleep(3_000);
  moves = (await bench.inventoryMoves(10)).filter((m) => m.requestedLasnaBlock > startLasna).reverse();

  const rows = readRows(jsonl);
  const records: MoveRecord[] = [];
  for (const m of moves) {
    const planTx = await lasnaPlanTx(ctx, m);
    const absorbed = m.asset === 'USDC' && m.inTx ? await absorbedUsdc(ctx, m.toChain, m.inTx) : undefined;
    records.push(recordOf(ctx, m, planTx, rows, absorbed));
  }
  const notes: string[] = [];
  const s1 = await bench.status();
  for (const kind of ['gETH', 'USDC'] as const) {
    const mine = records.filter((r) => r.kind === kind);
    if (mine.length === 0) {
      notes.push(`${kind}: no move was planned. Custody after the drain: Base ${JSON.stringify(jsonSafe(s1.chains.base.mirror.free))}, Unichain ${JSON.stringify(jsonSafe(s1.chains.unichain.mirror.free))}.`);
    } else if (mine.some((r) => r.status !== 'in')) {
      notes.push(`${kind}: a move did not land (${mine.map((r) => `#${r.id} ${r.status}`).join(', ')}).`);
    }
  }
  if (stopped) notes.push(String((stopped as Error).message));

  const lreactEnd = s1.rc.balance;
  const [dUsdcEnd, bGethEnd] = await Promise.all([
    ctx.read.unichain.readContract({ address: d.chains.unichain.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [deployer.address!] }),
    ctx.read.base.readContract({ address: d.chains.base.gEth, abi: erc20Abi, functionName: 'balanceOf', args: [bench.address!] }),
  ]);
  const result = MovesResult.parse({
    schema: 'gemel.moves/1',
    generatedAt: new Date().toISOString(),
    gitSha: gitSha(),
    inputs: {
      gitShaMeaning: 'code version that wrote this file',
      script: 'apps/bench/src/moves.ts',
      orders: 'results/raw/moves-orders.jsonl',
      sellers: bench.address,
      buyers: deployer.address,
      maxChunkUsdc: formatUnits(MAX_CHUNK, 6),
      marginPct: Number(MARGIN_PCT),
      pairGapMs: PAIR_GAP_MS,
      feePips: FEE_PIPS,
      deployment: { rc: d.lasna.rc, base: d.chains.base.hook, unichain: d.chains.unichain.hook },
      rpc: Object.fromEntries(CHAIN_KEYS.flatMap((c) => [[c, origin(readRpcUrl(c))], [`${c}Send`, origin(sendRpcUrl(c))]]).concat([['lasna', origin(readRpcUrl('lasna'))]])),
    },
    instance: d.instance,
    policy: {
      watermarkPct: 25,
      before: jsonSafe(before as object),
      plan: jsonSafe({
        ...plan,
        rule: POLICY_RULE,
      }),
    },
    orders: rows.map((r) => ({
      key: r.key,
      chain: r.chain,
      side: r.side,
      ...(r.orderId !== undefined ? { orderId: r.orderId.toString() } : {}),
      amountIn: r.amountIn.toString(),
      outcome: r.outcome,
      ...(r.originTx ? { originTx: r.originTx } : {}),
      ...(r.trace?.settle ? { settleTx: r.trace.settle.tx } : {}),
      ...(r.trace?.batch ? { batchId: r.trace.batch.batchId.toString() } : {}),
    })),
    triggerDefinition: TRIGGER_DEFINITION,
    units: UNITS,
    moves: records,
    notes: [...notes, ...CAVEATS],
    spent: {
      lreactWei: (lreactStart - lreactEnd).toString(),
      usdcDeployerUnichain: (dUsdc - dUsdcEnd).toString(),
      gEthBenchBase: (bGeth - bGethEnd).toString(),
    },
  });
  const out = join(root, 'results/moves.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  for (const r of records) {
    console.log(
      `${r.kind} ${r.from}->${r.to} #${r.id} ${r.status} amount ${r.amount} burn->land ${r.burnToLandMs ?? '-'} ms, trigger->land ${r.triggerToLandMs ?? '-'} ms${r.feeUsdc ? `, fee ${r.feeUsdc}` : ''}`,
    );
  }
  console.log(`lREACT spent ${formatEther(lreactStart - lreactEnd)}; clearing contract now ${formatEther(lreactEnd)}`);
  for (const n of notes) console.log(`note: ${n}`);
  return records.length >= 2 && records.every((r) => r.status === 'in') ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? `${e.name}: ${e.message}` : e);
      process.exit(1);
    },
  );
}
