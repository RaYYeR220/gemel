// Safety scoreboard: what the Foundry suite proved, plus live negative controls on both pools.
//
//   pnpm --filter @gemel/bench exec tsx src/safety.ts
//
// Reads results/raw/forge-tests.json (`forge test --json`), sends the pinned controls with GEMEL_BENCH_KEY and writes
// results/safety.json. Every reverting control is sent with an explicit gas limit so it lands on-chain (a revert is a
// receipt with status 0, replayed with eth_call at its block to name the error). The refund control rests an order
// that can never meet its limit and waits for the clearing contract to hand the input back.
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  toFunctionSelector,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
} from 'viem';
import {
  CHAINS,
  MAX_SQRT_PRICE,
  MIN_SQRT_PRICE,
  POOL_SWAP_TEST,
  SafetyResult,
  createGemel,
  encodeHookData,
  gemelHookAbi,
  poolSwapTestAbi,
  readRpcUrl,
  sendRpcUrl,
  swapCall,
  zeroForOneFor,
  type ChainKey,
  type Gemel,
  type SafetyControl,
} from '@gemel/sdk';
import { loadAccount } from './keys.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CHAIN_KEYS: readonly ChainKey[] = ['base', 'unichain'];
/** Explicit gas for a transaction that must revert: it is not simulated, so it lands and leaves a receipt. */
export const REVERT_GAS = 300_000n;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ forge

interface ForgeTest {
  status?: string;
  kind?: { Unit?: unknown; Fuzz?: { runs?: number }; Invariant?: { runs?: number; calls?: number; reverts?: number } };
}
type ForgeJson = Record<string, { test_results?: Record<string, ForgeTest> }>;

/** Counts from a `forge test --json` capture. Fuzz and invariant sizes are read from what the tests report. */
export function summarizeForge(json: unknown, fallback: { fuzzRuns: number; invariantRuns: number; invariantDepth: number }) {
  const suites = Object.values(json as ForgeJson);
  let tests = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let fuzzRuns = 0;
  let invariantRuns = 0;
  let invariantDepth = 0;
  for (const suite of suites) {
    for (const t of Object.values(suite.test_results ?? {})) {
      tests++;
      const s = (t.status ?? '').toLowerCase();
      if (s === 'success') passed++;
      else if (s === 'skipped') skipped++;
      else failed++;
      const f = t.kind?.Fuzz;
      if (f?.runs) fuzzRuns = Math.max(fuzzRuns, f.runs);
      const inv = t.kind?.Invariant;
      if (inv?.runs) {
        invariantRuns = Math.max(invariantRuns, inv.runs);
        if (inv.calls) invariantDepth = Math.max(invariantDepth, Math.round(inv.calls / inv.runs));
      }
    }
  }
  return {
    suites: suites.length,
    tests,
    passed,
    failed,
    ...(skipped ? { skipped } : {}),
    fuzzRuns: fuzzRuns || fallback.fuzzRuns,
    invariantRuns: invariantRuns || fallback.invariantRuns,
    invariantDepth: invariantDepth || fallback.invariantDepth,
  };
}

// ------------------------------------------------------------------ revert decoding

const HOOK_ERRORS = (gemelHookAbi as readonly { type: string; name?: string }[]).filter((x) => x.type === 'error');

/**
 * The hook's custom error inside revert data. A swap that fails in the hook reaches the caller wrapped (the
 * PoolManager's `WrappedError`, then the router's own), so the data is decoded as is first and, failing that, searched
 * for the error selectors the hook defines.
 */
export function revertName(data: Hex | undefined): string | undefined {
  if (!data || data === '0x') return undefined;
  try {
    const d = decodeErrorResult({ abi: gemelHookAbi, data });
    if (d.errorName) return d.errorName;
  } catch {
    // wrapped or not ours: search below
  }
  const hay = data.toLowerCase();
  for (const e of HOOK_ERRORS) {
    const sig = `${e.name}(${((e as { inputs?: { type: string }[] }).inputs ?? []).map((i) => i.type).join(',')})`;
    const sel = selectorOf(sig);
    if (sel && hay.includes(sel.slice(2))) return e.name;
  }
  return undefined;
}

function selectorOf(sig: string): Hex | undefined {
  try {
    return toFunctionSelector(`function ${sig}`);
  } catch {
    return undefined;
  }
}

/** Revert data out of a viem error, however deep the node put it. */
export function revertDataOf(e: unknown): Hex | undefined {
  const seen = new Set<unknown>();
  let cur: unknown = e;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const o = cur as { data?: unknown; cause?: unknown };
    if (typeof o.data === 'string' && /^0x[0-9a-fA-F]*$/.test(o.data) && o.data.length > 2) return o.data as Hex;
    if (o.data && typeof o.data === 'object' && typeof (o.data as { data?: unknown }).data === 'string') return (o.data as { data: Hex }).data;
    cur = o.cause;
  }
  return undefined;
}

export interface ReplayInput {
  from: Address;
  to: Address;
  data: Hex;
  value?: bigint;
  /** The receipt's block. */
  block: bigint;
}

/** Replays a reverted transaction with eth_call at its block (the head when the node has pruned that state). */
export async function replayRevert(client: PublicClient, tx: ReplayInput): Promise<{ data?: Hex; error?: string; replay: 'block' | 'latest' }> {
  const call = { account: tx.from, to: tx.to, data: tx.data, ...(tx.value ? { value: tx.value } : {}) } as const;
  const attempt = async (blockNumber: bigint | undefined) => {
    try {
      await client.call(blockNumber === undefined ? call : { ...call, blockNumber });
      return { succeeded: true as const };
    } catch (e) {
      return { succeeded: false as const, data: revertDataOf(e), message: e instanceof Error ? e.message.split('\n')[0] : String(e) };
    }
  };
  for (let i = 0; i < 4; i++) {
    const r = await attempt(tx.block);
    if (!r.succeeded && r.data) return { data: r.data, error: revertName(r.data), replay: 'block' };
    if (r.succeeded) return { error: undefined, replay: 'block' };
    await sleep(1500);
  }
  const r = await attempt(undefined);
  return r.succeeded ? { replay: 'latest' } : { data: r.data, error: revertName(r.data), replay: 'latest' };
}

// ------------------------------------------------------------------ verdicts

/** A revert control passes only when the transaction reverted and the error is the expected one. */
export function judgeRevert(
  expected: string,
  seen: { status: 'success' | 'reverted'; error?: string },
): { ok: boolean; observed: string } {
  if (seen.status === 'success') return { ok: false, observed: `succeeded, but ${expected} was expected` };
  if (seen.error === expected) return { ok: true, observed: `reverted with ${expected}` };
  return { ok: false, observed: `reverted with ${seen.error ?? 'an error that could not be named'}, not ${expected}` };
}

/** The refund control passes only when the order ended Refunded and the trader holds the input again. */
export function judgeRefund(seen: { status: number; inputBefore: bigint; inputAfter: bigint; waitedSec: number }): { ok: boolean; observed: string } {
  const returned = seen.inputAfter === seen.inputBefore;
  if (seen.status === 3 && returned) {
    return { ok: true, observed: `rested, then refunded by the clearing contract's callback after ${seen.waitedSec} s; the input came back in full` };
  }
  if (seen.status === 2) return { ok: false, observed: 'filled, but its limit was above any price the pool could pay' };
  if (seen.status === 3) return { ok: false, observed: 'refunded, but the trader balance did not return to its starting value' };
  return { ok: false, observed: `order status ${seen.status} after ${seen.waitedSec} s, not refunded` };
}

// ------------------------------------------------------------------ live controls

interface Env {
  gemel: Gemel;
  account: LocalAccount;
  read: Record<ChainKey, PublicClient>;
  send: Record<ChainKey, PublicClient>;
  log: (line: string) => void;
}

const link = (chain: ChainKey, tx: Hex) => `${CHAINS[chain].blockExplorers!.default.url}/tx/${tx}`;

/** Sends a transaction with the explicit revert gas and returns its receipt. */
async function sendLanding(env: Env, chain: ChainKey, tx: { to: Address; data: Hex; value?: bigint }) {
  const wallet = createWalletClient({ account: env.account, chain: CHAINS[chain], transport: http(sendRpcUrl(chain)) });
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, value: tx.value, gas: REVERT_GAS });
  const receipt = await env.send[chain].waitForTransactionReceipt({ hash, timeout: 90_000, pollingInterval: 1_000 });
  return { hash, receipt };
}

async function revertControl(
  env: Env,
  name: string,
  chain: ChainKey,
  expected: string,
  tx: { to: Address; data: Hex; value?: bigint },
): Promise<SafetyControl> {
  const { hash, receipt } = await sendLanding(env, chain, tx);
  const base = { name, chain, txHash: hash, expect: 'revert' as const, error: expected, block: Number(receipt.blockNumber), link: link(chain, hash) };
  if (receipt.status === 'success') {
    return { ...base, ...judgeRevert(expected, { status: 'success' }) };
  }
  const replay = await replayRevert(env.read[chain], { from: env.account.address, ...tx, block: receipt.blockNumber });
  const verdict = judgeRevert(expected, { status: 'reverted', error: replay.error });
  env.log(`${name} ${chain}: ${verdict.observed}`);
  return { ...base, ...verdict, replay: replay.replay };
}

const USDC_PER = (n: number) => BigInt(Math.round(n * 1e6));

/** The Universal Router transaction for a swap built by the SDK, with the hook data the caller names. */
function routerTx(env: Env, chain: ChainKey, side: 'buy' | 'sell', amountIn: bigint, recipient?: Address) {
  const call = swapCall(
    { chain, side, amountIn, minOut: 0n, deadline: 0, ...(recipient ? { recipient } : {}) },
    { deployment: env.gemel.deployment, trader: env.account.address, routerDeadline: Math.floor(Date.now() / 1000) + 600 },
  );
  return { to: call.to, data: call.data };
}

/** A PoolSwapTest swap with the given sign of `amountSpecified` and hook data. */
function poolSwapTestTx(env: Env, chain: ChainKey, amountSpecified: bigint, hookData: Hex) {
  const d = env.gemel.deployment.chains[chain];
  const zeroForOne = zeroForOneFor(d.poolKey, d.usdc, 'buy');
  return {
    to: POOL_SWAP_TEST[chain],
    data: encodeFunctionData({
      abi: poolSwapTestAbi,
      functionName: 'swap',
      args: [
        d.poolKey,
        { zeroForOne, amountSpecified, sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE + 1n : MAX_SQRT_PRICE - 1n },
        { takeClaims: false, settleUsingBurn: false },
        hookData,
      ],
    }),
  };
}

const orderStatus = async (env: Env, chain: ChainKey, id: bigint) =>
  (await env.read[chain].readContract({ address: env.gemel.deployment.chains[chain].hook, abi: gemelHookAbi, functionName: 'orders', args: [id] })).status;

/** 1. A resting limit buy cannot be reclaimed before its time. */
async function reclaimTooEarly(env: Env, chain: ChainKey): Promise<SafetyControl> {
  const amountIn = USDC_PER(0.2);
  const q = await env.gemel.quote({ side: 'buy', amountIn });
  const placed = await env.gemel.swap({ chain, side: 'buy', amountIn, minOut: q.amountOut * 10n, deadline: Math.floor(Date.now() / 1000) + 900 });
  env.log(`reclaimTooEarly ${chain}: limit buy #${placed.orderId} resting (${placed.txHash})`);
  const hook = env.gemel.deployment.chains[chain].hook;
  const row = await revertControl(env, 'reclaimTooEarly', chain, 'TooEarly', {
    to: hook,
    data: encodeFunctionData({ abi: gemelHookAbi, functionName: 'reclaim', args: [placed.orderId] }),
  });
  // The attempt must also have left the order alone.
  const after = await orderStatus(env, chain, placed.orderId);
  const stillPending = after === 1 || after === 3;
  return {
    ...row,
    orderId: placed.orderId.toString(),
    ok: row.ok && stillPending,
    observed: `${row.observed}; order #${placed.orderId} (placed in ${placed.txHash}) was not reclaimed (status ${after})`,
  };
}

/**
 * 2. A limit buy the pool can never meet rests, then the clearing contract refunds it and the input comes back.
 * A resting order is only looked at when a clearing runs, and a clearing runs when an order arrives, so once the
 * deadline has passed one small market buy goes in as the next order; its clearing carries the refund.
 */
async function limitNeverViolated(env: Env, chain: ChainKey): Promise<SafetyControl> {
  const amountIn = USDC_PER(0.2);
  const triggerIn = USDC_PER(0.1);
  const usdc = env.gemel.deployment.chains[chain].usdc;
  const bal = () => env.read[chain].readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [env.account.address] });
  const before = await bal();
  const q = await env.gemel.quote({ side: 'buy', amountIn });
  const deadline = Math.floor(Date.now() / 1000) + 120;
  const placed = await env.gemel.swap({ chain, side: 'buy', amountIn, minOut: q.amountOut * 2n, deadline });
  env.log(`limitNeverViolated ${chain}: limit buy #${placed.orderId} (minOut 2 x quote ${q.amountOut}) resting, ${placed.txHash}`);
  const t0 = Date.now();
  let status = 1;
  let trigger: Hex | undefined;
  while (Date.now() - t0 < 420_000) {
    status = await orderStatus(env, chain, placed.orderId);
    if (status !== 1) break;
    if (!trigger && Date.now() / 1000 > deadline + 6) {
      const t = await env.gemel.swap({ chain, side: 'buy', amountIn: triggerIn, slippageBps: 400, deadline: 0 });
      trigger = t.txHash;
      env.log(`limitNeverViolated ${chain}: deadline passed, next order #${t.orderId} sent to run a clearing (${t.txHash})`);
    }
    await sleep(2_000);
  }
  // The input is back when the balance equals what it was before, less the trigger order's own input.
  const expected = trigger ? before - triggerIn : before;
  let after = await bal();
  for (let i = 0; i < 15 && status === 3 && after !== expected; i++) {
    await sleep(2_000);
    after = await bal();
  }
  const waitedSec = Math.round((Date.now() - t0) / 1000);
  const v = judgeRefund({ status, inputBefore: expected, inputAfter: after, waitedSec });
  env.log(`limitNeverViolated ${chain}: ${v.observed} (USDC ${formatUnits(before, 6)} -> ${formatUnits(after, 6)})`);
  const refund = status === 3 ? await refundOf(env, chain, placed.orderId) : undefined;
  return {
    name: 'limitNeverViolated',
    chain,
    txHash: placed.txHash,
    expect: 'refund',
    observed: `${v.observed} (order #${placed.orderId}, limit ${q.amountOut * 2n} gETH wei against a quote of ${q.amountOut}; a resting order is refunded by the next clearing after its deadline${trigger ? `, here run by the order in ${trigger}` : ''}; USDC ${formatUnits(before, 6)} before and ${formatUnits(after, 6)} after, the difference being that order's own 0.1 USDC)`,
    ok: v.ok,
    block: Number(placed.blockNumber),
    link: link(chain, placed.txHash),
    orderId: placed.orderId.toString(),
    ...(refund ? { refund } : {}),
  };
}

/** The settlement that paid an order's refund and the batch whose clearing carried it, from the SDK's trace. */
export async function refundOf(env: Pick<Env, 'gemel'>, chain: ChainKey, orderId: bigint): Promise<NonNullable<SafetyControl['refund']> | undefined> {
  const t = await env.gemel.traceOrder(chain, orderId);
  if (t.outcome !== 'refunded' || !t.settle) return undefined;
  return {
    settleTx: t.settle.tx,
    settleId: t.settle.settleId.toString(),
    ...(t.batch ? { batchId: t.batch.batchId.toString(), lasnaTx: t.batch.lasnaTx, lasnaBlock: t.batch.lasnaBlock.toString() } : {}),
  };
}

const swapHookData = (recipient: Address) => encodeHookData(recipient, 0n, 0);

/** What each control shows, in words (the stable key is `name`). */
export const CONTROL_LABEL: Record<string, string> = {
  reclaimTooEarly: 'a resting limit order cannot be reclaimed before its reclaim time',
  limitNeverViolated: 'a resting limit that cannot be met is refunded with its input intact',
  exactOutputRejected: 'an exact-output swap is refused by the hook',
  missingHookDataRejected: 'a swap with no order data is refused by the hook',
  belowMinimumRejected: 'an order below the minimum size is refused by the hook',
  unpayableRecipientRejected: 'an order whose payout address is the USDC token itself is refused',
};

export const CONTROL_ORDER = [
  'reclaimTooEarly',
  'limitNeverViolated',
  'exactOutputRejected',
  'missingHookDataRejected',
  'belowMinimumRejected',
  'unpayableRecipientRejected',
] as const;

async function hasCode(client: PublicClient, address: Address) {
  const code = await client.getCode({ address });
  return !!code && code !== '0x';
}

async function runControls(env: Env): Promise<SafetyControl[]> {
  const out: SafetyControl[] = [];
  const me = env.account.address;
  const push = async (p: Promise<SafetyControl>) => {
    const row = await p;
    out.push(row);
    return row;
  };
  const skipped = (name: string, chain: ChainKey, expected: string, why: string): SafetyControl => ({
    name,
    chain,
    txHash: null,
    expect: 'revert',
    error: expected,
    observed: `skipped: ${why}`,
    ok: false,
    skipped: true,
  });

  await push(reclaimTooEarly(env, 'base'));
  await push(limitNeverViolated(env, 'unichain'));

  for (const chain of CHAIN_KEYS) {
    const pst = POOL_SWAP_TEST[chain];
    if (await hasCode(env.read[chain], pst)) {
      await push(revertControl(env, 'exactOutputRejected', chain, 'ExactOutputNotSupported', poolSwapTestTx(env, chain, 100_000n, swapHookData(me))));
      await push(revertControl(env, 'missingHookDataRejected', chain, 'MissingHookData', poolSwapTestTx(env, chain, -100_000n, '0x')));
    } else {
      out.push(skipped('exactOutputRejected', chain, 'ExactOutputNotSupported', `no PoolSwapTest is deployed at ${pst} on ${chain}`));
      out.push(skipped('missingHookDataRejected', chain, 'MissingHookData', `no PoolSwapTest is deployed at ${pst} on ${chain}`));
    }
  }
  for (const chain of CHAIN_KEYS) {
    await push(revertControl(env, 'belowMinimumRejected', chain, 'OrderTooSmall', routerTx(env, chain, 'buy', 50_000n)));
    // The recipient is the USDC token itself: a payout there could never be made.
    const usdc = env.gemel.deployment.chains[chain].usdc;
    await push(revertControl(env, 'unpayableRecipientRejected', chain, 'UnpayableRecipient', routerTx(env, chain, 'buy', 200_000n, getAddress(usdc))));
  }
  return out.map((r) => ({ ...r, label: CONTROL_LABEL[r.name] }));
}

/** A control name passes when every row of it ran and is ok; a skipped row never counts as a pass. */
export function controlsPassed(rows: readonly SafetyControl[]): { passed: number; of: number; failed: string[] } {
  const failed = CONTROL_ORDER.filter((n) => {
    const mine = rows.filter((r) => r.name === n);
    return mine.length === 0 || mine.some((r) => !r.ok);
  });
  return { passed: CONTROL_ORDER.length - failed.length, of: CONTROL_ORDER.length, failed: [...failed] };
}

// ------------------------------------------------------------------ main

function gitSha(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
  } catch {
    return 'unknown';
  }
}

const origin = (u: string) => new URL(u).origin;

export async function main(): Promise<number> {
  const forgePath = join(root, 'results/raw/forge-tests.json');
  if (!existsSync(forgePath)) throw new Error('results/raw/forge-tests.json is missing: run forge test --json first');
  const fuzzRuns = Number(process.env.FOUNDRY_FUZZ_RUNS ?? 256);
  const forge = summarizeForge(JSON.parse(readFileSync(forgePath, 'utf8')), {
    fuzzRuns,
    invariantRuns: Number(process.env.FOUNDRY_INVARIANT_RUNS ?? 256),
    invariantDepth: Number(process.env.FOUNDRY_INVARIANT_DEPTH ?? 500),
  });
  console.log(`forge: ${forge.suites} suites, ${forge.tests} tests, ${forge.passed} passed, ${forge.failed} failed`);

  const patch = process.argv.includes('--patch');
  const outPath = join(root, 'results/safety.json');
  const previous = patch ? JSON.parse(readFileSync(outPath, 'utf8')) : undefined;
  const account = patch ? undefined : loadAccount('GEMEL_BENCH_KEY');
  const gemel = createGemel(account ? { account } : {});
  const mk = (url: (c: ChainKey) => string) =>
    Object.fromEntries(CHAIN_KEYS.map((c) => [c, createPublicClient({ chain: CHAINS[c], transport: http(url(c)) })])) as unknown as Record<ChainKey, PublicClient>;
  const env = { gemel, account, read: mk(readRpcUrl), send: mk(sendRpcUrl), log: (l: string) => console.log(l) } as Env;

  let live: SafetyControl[];
  if (previous) {
    // Patch mode: no transactions. The recorded controls stay as they were; their labels and the refund's settlement are filled in.
    live = [];
    for (const r of previous.live as SafetyControl[]) {
      const row: SafetyControl = { ...r, label: CONTROL_LABEL[r.name] };
      if (r.expect === 'refund' && r.orderId && !r.refund) {
        const refund = await refundOf(env, r.chain, BigInt(r.orderId));
        if (refund) row.refund = refund;
      }
      live.push(row);
    }
  } else {
    const s = await gemel.status();
    if (s.rc.debt > 0n || s.rc.balance < 3n * 10n ** 18n) throw new Error(`clearing contract balance ${s.rc.balance} wei or debt ${s.rc.debt}: not running controls`);
    for (const c of CHAIN_KEYS) {
      const sent = await gemel.ensureApprovals(c);
      if (sent.length) console.log(`${c}: ${sent.length} approvals sent`);
    }
    live = await runControls(env);
  }
  const board = await gemel.scoreboard();
  const st = await gemel.status();
  const unsettled = board.orders - board.filled - board.refunded - board.reclaimed;
  const scoreboardNote =
    `Counts every order since deployment on both hooks (not only the controls). ${unsettled} of ${board.orders} orders are neither filled, refunded nor reclaimed: ` +
    `${st.rc.restingCount} of them were resting limit orders (${st.rc.openCount} open) at the time of this read, and a resting limit is refunded by the next clearing after its deadline, ` +
    `so it stays in this gap until another order arrives.`;
  const result = SafetyResult.parse({
    schema: 'gemel.safety/1',
    generatedAt: new Date().toISOString(),
    gitSha: gitSha(),
    inputs: {
      gitShaMeaning: 'code version that wrote this file',
      forgeCommand: `FOUNDRY_FUZZ_RUNS=${forge.fuzzRuns} forge test --json`,
      forgeCommandMeaning: 'the command that produced results/raw/forge-tests.json, with the fuzz runs the capture itself reports',
      forgeRaw: 'results/raw/forge-tests.json',
      trader: account?.address ?? previous?.inputs?.trader,
      revertGas: REVERT_GAS.toString(),
      deployment: { rc: gemel.deployment.lasna.rc, base: gemel.deployment.chains.base.hook, unichain: gemel.deployment.chains.unichain.hook },
      poolSwapTest: { base: POOL_SWAP_TEST.base, unichain: POOL_SWAP_TEST.unichain },
      rpc: Object.fromEntries(CHAIN_KEYS.flatMap((c) => [[c, origin(readRpcUrl(c))], [`${c}Send`, origin(sendRpcUrl(c))]])),
      script: 'apps/bench/src/safety.ts',
      ...(patch ? { regeneratedFrom: 'rewritten from the recorded run; no transactions sent' } : {}),
    },
    forge,
    live,
    units: { gETH: 'wei (18 dp)', USDC: 'raw units (6 dp); 1000000 = 1 USDC', gas: 'gas units' },
    scoreboardNote,
    scoreboard: board,
  });
  const out = join(root, 'results/safety.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');

  const c = controlsPassed(live);
  for (const r of live) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name.padEnd(28)} ${r.chain.padEnd(8)} ${r.observed}`);
  console.log(`controls ${c.passed}/${c.of} ok${c.failed.length ? `, not ok: ${c.failed.join(', ')}` : ''}; forge failed ${forge.failed}`);
  return c.passed === c.of && forge.failed === 0 ? 0 : 1;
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
