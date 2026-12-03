// Records, from the live deployment, every JSON-RPC answer the read path needs for the offline tests in
// test/read.test.ts, and writes them to test/fixtures/live/. Orders are named on the command line as chain:id pairs
// (default: the bench orders 3-5 on each chain and the first cross-chain pair, order 2 on each chain).
//
//   tsx scripts/capture-fixtures.ts [--pair] [base:5 unichain:5 ...]
//
// --pair first places a fresh cross-chain pair from GEMEL_BENCH_KEY: a minimum Base buy and a minimum Unichain sell,
// signed ahead and sent together so one batch can clear both, each protected 50 bps under its quote. It checks the
// clearing contract first and stops if it holds under 3 lREACT or owes the system contract anything.
//
// Two fixtures are derived from captured ones, for cases the live pool has not produced, and say so in `synthetic`:
// an order whose first settlement was refused and re-settled under the next id, and a refunded order.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  decodeFunctionData,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionResult,
  formatEther,
  getAbiItem,
  http,
  toEventSelector,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CHAINS,
  CHAIN_INDEX,
  MIN_BUY_IN,
  MIN_SELL_IN,
  createGemel,
  gemelClearingAbi,
  loadDeployment,
  gemelHookAbi,
  readRpcUrl,
  sendRpcUrl,
  type ChainKey,
  type Gemel,
  type OrderTrace,
} from '../src/index.ts';
import {
  emptyRecord,
  recordingTransports,
  rpcKey,
  toJson,
  type Net,
  type RpcFixture,
  type RpcRecord,
} from '../test/rpcFixture.ts';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'live');
const RC_FLOOR = 3n * 10n ** 18n;
const URLS: Record<Net, string> = { base: readRpcUrl('base'), unichain: readRpcUrl('unichain'), lasna: readRpcUrl('lasna') };

const show = (v: unknown) => JSON.stringify(toJson(v));

function write(f: RpcFixture) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `${f.name}.json`), JSON.stringify(f, null, 1) + '\n');
  console.log(`wrote ${f.name}.json (${Object.values(f.rpc).reduce((n, r) => n + Object.keys(r).length, 0)} answers)`);
}

const DEPLOYMENT = loadDeployment('main');

async function capture<T>(name: string, subject: Record<string, string>, run: (g: Gemel) => Promise<T>) {
  const rpc = emptyRecord();
  const g = createGemel({ deployment: DEPLOYMENT, transports: recordingTransports(URLS, rpc) });
  const result = await run(g);
  const fixture: RpcFixture = {
    schema: 'gemel.rpc-fixture/1',
    name,
    capturedAt: new Date().toISOString(),
    subject,
    deployment: toJson(DEPLOYMENT),
    rpc,
    expected: toJson(result),
  };
  write(fixture);
  return { fixture, result };
}

/** A fresh Base buy and Unichain sell, sent together. */
async function placePair(): Promise<[bigint, bigint]> {
  const key = process.env.GEMEL_BENCH_KEY;
  if (!key) throw new Error('--pair needs GEMEL_BENCH_KEY');
  const account = privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as Hex);
  const g = createGemel({ account, deployment: DEPLOYMENT });
  const before = await g.status();
  console.log(`clearing contract: ${formatEther(before.rc.balance)} lREACT, debt ${before.rc.debt}`);
  if (before.rc.debt > 0n || before.rc.balance < RC_FLOOR) throw new Error('clearing contract below its floor; not placing orders');

  const nonce = (chain: ChainKey) =>
    createPublicClient({ chain: CHAINS[chain], transport: http(sendRpcUrl(chain)) }).getTransactionCount({
      address: account.address,
      blockTag: 'pending',
    });
  const [nb, nu] = await Promise.all([nonce('base'), nonce('unichain')]);
  const buy = { chain: 'base', side: 'buy', amountIn: MIN_BUY_IN, slippageBps: 50 } as const;
  const sell = { chain: 'unichain', side: 'sell', amountIn: MIN_SELL_IN, slippageBps: 50 } as const;
  const [mb, ms] = await Promise.all([g.resolveMinOut(buy), g.resolveMinOut(sell)]);
  console.log(`minOut: base buy ${mb.minOut} gETH wei, unichain sell ${ms.minOut} USDC units`);
  const [rb, ru] = await Promise.all([g.signSwap(mb, nb), g.signSwap(ms, nu)]);
  const [pb, pu] = await Promise.all([g.sendSigned('base', rb), g.sendSigned('unichain', ru)]);
  console.log(`placed: base #${pb.orderId} ${pb.txHash}, unichain #${pu.orderId} ${pu.txHash}`);
  const [tb, tu] = await Promise.all([g.watchFill('base', pb.orderId), g.watchFill('unichain', pu.orderId)]);
  for (const [t, p] of [[tb, pb], [tu, pu]] as const) {
    console.log(`${t.chain} #${t.orderId}: ${t.outcome}, ${t.latencyMs} ms block to block, seen by client ${t.observedAtMs! - p.sentAtMs} ms after send`);
  }
  const after = await g.status();
  console.log(`clearing contract: ${formatEther(after.rc.balance)} lREACT (${formatEther(before.rc.balance - after.rc.balance)} spent)`);
  return [pb.orderId, pu.orderId];
}

// ---- derived fixtures

const lasnaCall = (rpc: RpcRecord, fn: string, chain: ChainKey, orderId: bigint) =>
  Object.keys(rpc.lasna).find((k) => {
    if (!k.startsWith('eth_call ')) return false;
    const [{ data }] = JSON.parse(k.slice('eth_call '.length)) as [{ data: Hex }];
    try {
      const d = decodeFunctionData({ abi: gemelClearingAbi, data });
      return d.functionName === fn && d.args[0] === CHAIN_INDEX[chain] && d.args[1] === orderId;
    } catch {
      return false;
    }
  })!;

const hookOrdersCall = (rpc: RpcRecord, chain: ChainKey) =>
  Object.keys(rpc[chain]).find((k) => {
    if (!k.startsWith('eth_call ')) return false;
    const [{ data }] = JSON.parse(k.slice('eth_call '.length)) as [{ data: Hex }];
    try {
      return decodeFunctionData({ abi: gemelHookAbi, data }).functionName === 'orders';
    } catch {
      return false;
    }
  })!;

const topic = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const SETTLEMENT_APPLIED = toEventSelector(getAbiItem({ abi: gemelHookAbi, name: 'SettlementApplied' }));
const FILL_SKIPPED = toEventSelector(getAbiItem({ abi: gemelHookAbi, name: 'FillSkipped' }));

/** Moves every recorded `eth_getLogs` whose filter has `from` at topic position `pos` to `to`, in key and in logs. */
function retopic(rec: Record<string, unknown>, pos: number, from: Hex, to: Hex) {
  for (const k of Object.keys(rec)) {
    if (!k.startsWith('eth_getLogs ')) continue;
    const [filter] = JSON.parse(k.slice('eth_getLogs '.length)) as [{ topics?: (Hex | Hex[] | null)[] }];
    const t = filter.topics?.[pos];
    if (t === undefined || t === null) continue;
    const list = Array.isArray(t) ? t : [t];
    if (!list.includes(from)) continue;
    filter.topics![pos] = Array.isArray(t) ? t.map((x) => (x === from ? to : x)) : to;
    const logs = (rec[k] as { topics: Hex[] }[]).map((l) => ({ ...l, topics: l.topics.map((x, i) => (i === pos && x === from ? to : x)) }));
    delete rec[k];
    rec[rpcKey('eth_getLogs', [filter])] = logs;
  }
}

/**
 * The order's first settlement (`n`) refused on its chain, the order re-cleared and paid under `n + 1`: the record's
 * settle id becomes `n + 1`, the paying `SettlementApplied` and its `CallbackSent` move to `n + 1`, and a
 * `FillSkipped(orderId, n)` lands five blocks after the order, in a transaction of its own.
 */
function resettled(src: RpcFixture, chain: ChainKey, t: OrderTrace): RpcFixture {
  const rpc = structuredClone(src.rpc);
  const n = t.settle!.settleId;
  const k = lasnaCall(rpc, 'orderOf', chain, t.orderId);
  const rec = decodeFunctionResult({ abi: gemelClearingAbi, functionName: 'orderOf', data: rpc.lasna[k] as Hex });
  rpc.lasna[k] = encodeFunctionResult({ abi: gemelClearingAbi, functionName: 'orderOf', result: { ...rec, settleId: Number(n + 1n) } });
  retopic(rpc.lasna, 2, topic(n), topic(n + 1n));
  retopic(rpc[chain], 1, topic(n), topic(n + 1n));
  const skipped = 5n;
  const hook = Object.keys(rpc[chain]).find((key) => key.startsWith('eth_getLogs ') && key.includes(topic(n + 1n)))!;
  const logs = rpc[chain][hook] as Record<string, unknown>[];
  const paying = logs[0];
  const skip = {
    ...paying,
    topics: [FILL_SKIPPED, topic(t.orderId), topic(n)],
    data: encodeAbiParameters([{ type: 'uint8' }], [2]),
    blockHash: `0x${'5d'.repeat(32)}`,
    blockNumber: `0x${(t.originBlock + skipped).toString(16)}`,
    transactionHash: `0x${'5e'.repeat(32)}`,
    logIndex: '0x0',
    transactionIndex: '0x0',
  };
  rpc[chain][hook] = [skip, ...logs];
  return {
    schema: 'gemel.rpc-fixture/1',
    name: `${src.name}-resettled`,
    capturedAt: src.capturedAt,
    synthetic: {
      from: src.name,
      change: `orderOf.settleId ${n} -> ${n + 1n}; the paying SettlementApplied and its CallbackSent re-labelled ${n + 1n}; a FillSkipped(${t.orderId}, ${n}, InsufficientCustody) added at block ${t.originBlock + skipped}`,
    },
    subject: { ...src.subject, settleId: String(n + 1n), refusedSettleId: String(n), refusedTx: skip.transactionHash },
    deployment: src.deployment,
    rpc,
  };
}

/** The same order paid back its input instead: hook status Refunded, the record's refund flag set, no fill. */
function refunded(src: RpcFixture, chain: ChainKey, t: OrderTrace): RpcFixture {
  const rpc = structuredClone(src.rpc);
  const ok = hookOrdersCall(rpc, chain);
  const order = decodeFunctionResult({ abi: gemelHookAbi, functionName: 'orders', data: rpc[chain][ok] as Hex });
  rpc[chain][ok] = encodeFunctionResult({ abi: gemelHookAbi, functionName: 'orders', result: { ...order, status: 3 } });
  const rk = lasnaCall(rpc, 'orderOf', chain, t.orderId);
  const rec = decodeFunctionResult({ abi: gemelClearingAbi, functionName: 'orderOf', data: rpc.lasna[rk] as Hex });
  rpc.lasna[rk] = encodeFunctionResult({ abi: gemelClearingAbi, functionName: 'orderOf', result: { ...rec, flags: rec.flags | 1 } });
  const sk = lasnaCall(rpc, 'settledOut', chain, t.orderId);
  rpc.lasna[sk] = encodeFunctionResult({ abi: gemelClearingAbi, functionName: 'settledOut', result: 0n });
  for (const key of Object.keys(rpc[chain])) {
    if (!key.startsWith('eth_getLogs ')) continue;
    rpc[chain][key] = (rpc[chain][key] as { topics: Hex[]; data: Hex }[]).map((l) =>
      l.topics[0] === SETTLEMENT_APPLIED ? { ...l, data: encodeAbiParameters([{ type: 'uint8' }, { type: 'uint8' }, { type: 'uint8' }], [0, 1, 0]) } : l,
    );
  }
  return {
    schema: 'gemel.rpc-fixture/1',
    name: `${src.name}-refunded`,
    capturedAt: src.capturedAt,
    synthetic: { from: src.name, change: 'hook status Filled -> Refunded; orderOf.flags |= REFUND; settledOut 0; SettlementApplied counts (1,0,0) -> (0,1,0)' },
    subject: src.subject,
    deployment: src.deployment,
    rpc,
  };
}


// ---- main

const args = process.argv.slice(2);
const orders: [ChainKey, bigint][] = args
  .filter((a) => /^(base|unichain):\d+$/.test(a))
  .map((a) => {
    const [c, id] = a.split(':');
    return [c as ChainKey, BigInt(id)];
  });
if (orders.length === 0) {
  for (const id of [2n, 3n, 4n, 5n]) orders.push(['base', id], ['unichain', id]);
}
if (args.includes('--pair')) {
  const [b, u] = await placePair();
  orders.push(['base', b], ['unichain', u]);
}

const traces = new Map<string, { fixture: RpcFixture; trace: OrderTrace }>();
for (const [chain, id] of orders) {
  const { fixture, result } = await capture(`order-${chain}-${id}`, { kind: 'traceOrder', chain, orderId: String(id) }, (g) => g.traceOrder(chain, id));
  traces.set(`${chain}:${id}`, { fixture, trace: result });
  console.log(`  ${show(result)}`);
}

const base5 = traces.get('base:5');
if (base5) write(resettled(base5.fixture, 'base', base5.trace));
const uni5 = traces.get('unichain:5');
if (uni5) write(refunded(uni5.fixture, 'unichain', uni5.trace));

const { result: st } = await capture('status', { kind: 'status' }, (g) => g.status());
console.log(`  ${show(st)}`);
const { result: sb } = await capture('scoreboard', { kind: 'scoreboard' }, (g) => g.scoreboard());
console.log(`  ${show(sb)}`);
const { result: mv } = await capture('moves', { kind: 'inventoryMoves', limit: '10' }, (g) => g.inventoryMoves(10));
for (const m of mv) console.log(`  ${show(m)}`);
