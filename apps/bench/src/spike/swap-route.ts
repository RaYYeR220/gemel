// Which router carries a Gemel order on each testnet. Tries Uniswap's Universal Router first (V4_SWAP with
// SWAP_EXACT_IN_SINGLE + SETTLE_ALL, then the same plan ending in TAKE_ALL), and falls back to v4's PoolSwapTest.
// Every plan is simulated with eth_call before anything is sent; the first one that simulates is sent for real
// with a 0.1 USDC market buy from the bench key, and the run waits for the clearing to fill it.
// The calldata is encoded here by hand, apart from the SDK's encoder, and stored so the SDK can be checked against it.
//
//   GEMEL_BENCH_KEY=0x… pnpm --filter @gemel/bench exec tsx src/spike/swap-route.ts [base|unichain]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  concatHex,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  getAbiItem,
  getAddress,
  http,
  maxUint256,
  parseEventLogs,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  CHAINS,
  PERMIT2,
  POOL_SWAP_TEST,
  REACTIVE_SYSTEM,
  RPC_DEFAULTS,
  SwapRouteChain,
  SwapRouteResult,
  UNIVERSAL_ROUTER,
  erc20Abi,
  gemelHookAbi,
  payableAbi,
  permit2Abi,
  poolSwapTestAbi,
  rpcUrl,
  universalRouterAbi,
  type ChainKey,
  type SwapRoute,
} from '@gemel/sdk';
import { loadAccount } from '../keys.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const outPath = join(root, 'results', 'raw', 'swap-route.json');
// A chain recorded before the other one has run waits here, outside the repository.
const partialPath = join(tmpdir(), 'gemel-swap-route.partial.json');
const deploymentsDir = join(root, 'contracts', 'deployments');

const AMOUNT_IN = 100_000n; // 0.1 USDC, the hook's minimum buy
const RC_FLOOR = 3n * 10n ** 18n; // abort below 3 lREACT on the clearing contract
const MIN_SQRT_PRICE = 4295128739n;
const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;
const PERMIT2_MAX = 2n ** 160n - 1n;
const STATUS_FILLED = 2;
const STATUS_REFUNDED = 3;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown) => ((e as { shortMessage?: string }).shortMessage ?? String(e)).split('\n')[0].slice(0, 240);

interface PoolKeyJson { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }
interface ChainRecord { hook: Address; gEth: Address; usdc: Address; poolKey: PoolKeyJson }

const CHAIN_FILE: Record<ChainKey, string> = { base: '84532.json', unichain: '1301.json' };
const READ_RPC: Record<ChainKey, string> = { base: rpcUrl('BASE', RPC_DEFAULTS.base), unichain: rpcUrl('UNICHAIN', RPC_DEFAULTS.unichain) };
const SEND_RPC: Record<ChainKey, string> = { base: RPC_DEFAULTS.baseSend, unichain: READ_RPC.unichain };

const poolKeyComponents = [
  { name: 'currency0', type: 'address' },
  { name: 'currency1', type: 'address' },
  { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' },
  { name: 'hooks', type: 'address' },
] as const;

/** IV4Router.ExactInputSingleParams, as abi.encode(struct) lays it out. */
const exactInputSingleParam = [
  {
    type: 'tuple',
    components: [
      { name: 'poolKey', type: 'tuple', components: poolKeyComponents },
      { name: 'zeroForOne', type: 'bool' },
      { name: 'amountIn', type: 'uint128' },
      { name: 'amountOutMinimum', type: 'uint128' },
      { name: 'hookData', type: 'bytes' },
    ],
  },
] as const;

interface Plan { route: SwapRoute; takeAll: boolean }

function urCalldata(key: PoolKeyJson, zeroForOne: boolean, hookData: Hex, takeAll: boolean, routerDeadline: number): Hex {
  const input = zeroForOne ? key.currency0 : key.currency1;
  const output = zeroForOne ? key.currency1 : key.currency0;
  const swap = encodeAbiParameters(exactInputSingleParam, [
    { poolKey: key, zeroForOne, amountIn: AMOUNT_IN, amountOutMinimum: 0n, hookData },
  ]);
  const settleAll = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [input, AMOUNT_IN]);
  const params: Hex[] = [swap, settleAll];
  let actions: Hex = '0x060c'; // SWAP_EXACT_IN_SINGLE, SETTLE_ALL
  if (takeAll) {
    params.push(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [output, 0n]));
    actions = concatHex([actions, '0x0f']); // TAKE_ALL
  }
  const v4Input = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [actions, params]);
  return encodeFunctionData({ abi: universalRouterAbi, functionName: 'execute', args: ['0x10', [v4Input], BigInt(routerDeadline)] });
}

function pstCalldata(key: PoolKeyJson, zeroForOne: boolean, hookData: Hex): Hex {
  return encodeFunctionData({
    abi: poolSwapTestAbi,
    functionName: 'swap',
    args: [
      key,
      { zeroForOne, amountSpecified: -AMOUNT_IN, sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_PRICE + 1n : MAX_SQRT_PRICE - 1n },
      { takeClaims: false, settleUsingBurn: false },
      hookData,
    ],
  });
}

async function rcGuard(): Promise<void> {
  const lasna = createPublicClient({ chain: CHAINS.lasna, transport: http() });
  const rc = JSON.parse(readFileSync(join(deploymentsDir, 'lasna.json'), 'utf8')).rc as Address;
  const [bal, debt] = await Promise.all([
    lasna.getBalance({ address: rc }),
    lasna.readContract({ address: REACTIVE_SYSTEM, abi: payableAbi, functionName: 'debt', args: [rc] }),
  ]);
  console.log(`  clearing contract ${formatEther(bal)} lREACT, debt ${debt}`);
  if (debt > 0n) throw new Error('clearing contract has system debt; fills are halted');
  if (bal < RC_FLOOR) throw new Error('clearing contract below 3 lREACT; top it up first');
}

async function runChain(chain: ChainKey): Promise<SwapRouteChain> {
  const account = loadAccount('GEMEL_BENCH_KEY');
  const trader = account.address;
  const rec = JSON.parse(readFileSync(join(deploymentsDir, CHAIN_FILE[chain]), 'utf8')) as ChainRecord;
  const key = rec.poolKey;
  const usdc = getAddress(rec.usdc);
  const zeroForOne = getAddress(key.currency0) === usdc; // a buy pays USDC in
  const reads = createPublicClient({ chain: CHAINS[chain], transport: http(READ_RPC[chain]) }) as PublicClient;
  const sends = createPublicClient({ chain: CHAINS[chain], transport: http(SEND_RPC[chain]) }) as PublicClient;
  const wallet = createWalletClient({ account, chain: CHAINS[chain], transport: http(SEND_RPC[chain]) });

  const send = async (to: Address, data: Hex): Promise<Hex> => {
    const hash = await wallet.sendTransaction({ to, data });
    const r = await sends.waitForTransactionReceipt({ hash, pollingInterval: 250, timeout: 60_000 });
    if (r.status !== 'success') throw new Error(`${chain}: ${hash} reverted`);
    // Public endpoints balance across nodes; let the read side catch up before simulating on top of this.
    for (let seen = 0, i = 0; seen < 3 && i < 40; i++) {
      seen = (await reads.getBlockNumber({ cacheTime: 0 })) > r.blockNumber ? seen + 1 : 0;
      await sleep(500);
    }
    return hash;
  };

  console.log(`${chain}: trader ${trader}`);
  await rcGuard();
  const approvals: { what: string; txHash: Hex }[] = [];
  const attempts: SwapRouteChain['attempts'] = [];
  const ur = UNIVERSAL_ROUTER[chain];
  const now = () => Math.floor(Date.now() / 1000);

  // Universal Router: ERC20 → Permit2 (max), Permit2 → router (max uint160, 30 days).
  if ((await reads.readContract({ address: usdc, abi: erc20Abi, functionName: 'allowance', args: [trader, PERMIT2] })) < AMOUNT_IN) {
    approvals.push({ what: 'USDC.approve(Permit2, max)', txHash: await send(usdc, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [PERMIT2, maxUint256] })) });
  }
  const [p2amount, p2exp] = await reads.readContract({ address: PERMIT2, abi: permit2Abi, functionName: 'allowance', args: [trader, usdc, ur] });
  if (p2amount < AMOUNT_IN || p2exp < now() + 3600) {
    const data = encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [usdc, ur, PERMIT2_MAX, now() + 30 * 86400] });
    approvals.push({ what: 'Permit2.approve(USDC, UniversalRouter, 2^160-1, +30d)', txHash: await send(PERMIT2, data) });
  }

  const hookData = encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint40' }], [trader, 0n, 0]);
  let chosen: { plan: Plan; to: Address; data: Hex; routerDeadline: number } | undefined;
  for (const plan of [{ route: 'universal-router', takeAll: false }, { route: 'universal-router', takeAll: true }] as Plan[]) {
    const routerDeadline = now() + 600;
    const data = urCalldata(key, zeroForOne, hookData, plan.takeAll, routerDeadline);
    try {
      await reads.call({ account: trader, to: ur, data });
      attempts.push({ ...plan, ok: true });
      chosen = { plan, to: ur, data, routerDeadline };
      break;
    } catch (e) {
      attempts.push({ ...plan, ok: false, error: errText(e) });
      console.log(`  ${plan.route}${plan.takeAll ? ' + TAKE_ALL' : ''} reverts: ${errText(e)}`);
    }
  }
  if (!chosen) {
    const pst = POOL_SWAP_TEST[chain];
    if ((await reads.readContract({ address: usdc, abi: erc20Abi, functionName: 'allowance', args: [trader, pst] })) < AMOUNT_IN) {
      approvals.push({ what: 'USDC.approve(PoolSwapTest, max)', txHash: await send(usdc, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [pst, maxUint256] })) });
    }
    const plan: Plan = { route: 'pool-swap-test', takeAll: false };
    const data = pstCalldata(key, zeroForOne, hookData);
    try {
      await reads.call({ account: trader, to: pst, data });
      attempts.push({ ...plan, ok: true });
      chosen = { plan, to: pst, data, routerDeadline: now() + 600 };
    } catch (e) {
      attempts.push({ ...plan, ok: false, error: errText(e) });
      throw new Error(`${chain}: no route simulates: ${JSON.stringify(attempts)}`);
    }
  }

  const nextId = await reads.readContract({ address: rec.hook, abi: gemelHookAbi, functionName: 'nextOrderId' });
  const hash = await wallet.sendTransaction({ to: chosen.to, data: chosen.data });
  const receipt = await sends.waitForTransactionReceipt({ hash, pollingInterval: 250, timeout: 60_000 });
  if (receipt.status !== 'success') throw new Error(`${chain}: swap ${hash} reverted`);
  const placed = parseEventLogs({ abi: gemelHookAbi, eventName: 'OrderPlaced', logs: receipt.logs }).find(
    (l) => getAddress(l.address) === getAddress(rec.hook),
  );
  if (!placed) throw new Error(`${chain}: no OrderPlaced in ${hash}`);
  const orderId = placed.args.orderId;
  console.log(`  ${chosen.plan.route}${chosen.plan.takeAll ? ' + TAKE_ALL' : ''}: order ${orderId} (expected ≥ ${nextId}) in ${hash}, gas ${receipt.gasUsed}`);
  if (getAddress(placed.args.recipient) !== trader) throw new Error(`${chain}: order recipient ${placed.args.recipient} is not the trader`);

  const fill = await waitFill(chain, reads, rec, orderId, receipt.blockNumber, trader);
  return SwapRouteChain.parse({
    chain,
    chainId: CHAINS[chain].id,
    route: chosen.plan.route,
    router: chosen.to,
    hook: rec.hook,
    trader,
    params: {
      poolKey: key,
      zeroForOne,
      amountIn: AMOUNT_IN.toString(),
      minOut: '0',
      hookDeadline: 0,
      recipient: trader,
      routerDeadline: chosen.routerDeadline,
      takeAll: chosen.plan.takeAll,
    },
    calldata: chosen.data,
    attempts,
    approvals,
    txHash: hash,
    blockNumber: Number(receipt.blockNumber),
    gasUsed: Number(receipt.gasUsed),
    orderId: Number(orderId),
    orderRecipient: placed.args.recipient,
    fill,
  });
}

/** Polls the order until the clearing settles it, then finds the settle transaction that paid it. */
async function waitFill(chain: ChainKey, reads: PublicClient, rec: ChainRecord, orderId: bigint, fromBlock: bigint, trader: Address): Promise<SwapRouteChain['fill']> {
  const t0 = Date.now();
  let status = 1;
  while (Date.now() - t0 < 90_000) {
    status = (await reads.readContract({ address: rec.hook, abi: gemelHookAbi, functionName: 'orders', args: [orderId] })).status;
    if (status === STATUS_FILLED || status === STATUS_REFUNDED) break;
    await sleep(1000);
  }
  if (status !== STATUS_FILLED && status !== STATUS_REFUNDED) {
    console.log(`  order ${orderId} still pending after 90 s`);
    return null;
  }
  const toBlock = await reads.getBlockNumber();
  const logs = await reads.getLogs({
    address: rec.hook,
    event: getAbiItem({ abi: gemelHookAbi, name: 'SettlementApplied' }),
    fromBlock,
    toBlock,
  });
  const paidToken = getAddress(status === STATUS_FILLED ? rec.gEth : rec.usdc);
  for (const log of logs) {
    const r = await reads.getTransactionReceipt({ hash: log.transactionHash! });
    const transfer = r.logs.find(
      (l) =>
        getAddress(l.address) === paidToken &&
        l.topics[0] === '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' &&
        l.topics[2] !== undefined &&
        getAddress(`0x${l.topics[2].slice(26)}`) === trader,
    );
    if (transfer) {
      console.log(`  ${status === STATUS_FILLED ? 'filled' : 'refunded'} in ${log.transactionHash} (block ${log.blockNumber}), ${((Date.now() - t0) / 1000).toFixed(1)} s after the receipt`);
      return {
        status: status === STATUS_FILLED ? 'filled' : 'refunded',
        settleTxHash: log.transactionHash!,
        settleBlock: Number(log.blockNumber),
        amountOut: BigInt(transfer.data).toString(),
      };
    }
  }
  throw new Error(`${chain}: order ${orderId} settled but no payout to the trader found in blocks ${fromBlock}..${toBlock}`);
}

async function main() {
  const only = process.argv[2] as ChainKey | undefined;
  const chains: ChainKey[] = only ? [only] : ['base', 'unichain'];
  const prev = existsSync(outPath) ? SwapRouteResult.parse(JSON.parse(readFileSync(outPath, 'utf8'))) : undefined;
  const partial = existsSync(partialPath) ? (JSON.parse(readFileSync(partialPath, 'utf8')) as Record<string, unknown>) : {};
  const done: Partial<Record<ChainKey, SwapRouteChain>> = { ...prev?.chains };
  for (const [c, v] of Object.entries(partial)) done[c as ChainKey] = SwapRouteChain.parse(v);
  for (const c of chains) {
    done[c] = await runChain(c);
    writeFileSync(partialPath, JSON.stringify(done, null, 2));
  }
  if (!done.base || !done.unichain) {
    console.log(`one chain still missing (kept in ${partialPath}); run the other before the file is written`);
    return;
  }
  let gitSha = 'unknown';
  try { gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim(); } catch { /* not a checkout */ }
  const out = SwapRouteResult.parse({
    schema: 'gemel.swaproute/1',
    generatedAt: new Date().toISOString(),
    gitSha,
    inputs: {
      script: 'apps/bench/src/spike/swap-route.ts',
      amountIn: AMOUNT_IN.toString(),
      side: 'buy',
      plans: ['universal-router: V4_SWAP [SWAP_EXACT_IN_SINGLE, SETTLE_ALL]', 'universal-router: V4_SWAP [SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL]', 'pool-swap-test'],
      rpc: { base: { read: READ_RPC.base, send: SEND_RPC.base }, unichain: { read: READ_RPC.unichain, send: SEND_RPC.unichain } },
    },
    chains: { base: done.base, unichain: done.unichain },
  });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n');
  console.log(`wrote ${outPath}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
