// The live side-by-side: the same trades on Gemel and on two plain Uniswap v4 pools holding the same depth between them.
//
//   pnpm --filter @gemel/bench exec tsx src/control/slice.ts [--pairs 10] [--out results/control-slice.json]
//
// Each pair is a Base buy of 0.3 USDC and a Unichain sell of the same notional at the mid. On Gemel the two orders are
// timed to co-arrive and clear together at one price; on the control pools they run back to back, and one arbitrage
// step follows. Needs GEMEL_BENCH_KEY. Every pair that is run is either kept or listed as discarded with its reason.
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, formatUnits, http, type Hex, type PublicClient } from 'viem';
import {
  CHAINS,
  poolManagerSwapEvent,
  ControlSliceResult,
  FEE_PIPS,
  POOL_MANAGER,
  Q96,
  controlArbStep,
  controlPrices,
  controlSwap,
  ensureControlApprovals,
  gapBps,
  gemelHookAbi,
  loadControl,
  minOutFromQuote,
  priceX96FromSqrt,
  baseIsCurrency0,
  USDC,
  readRpcUrl,
  sendRpcUrl,
  createGemel,
  type ChainKey,
  type ControlSlicePair,
  type Gemel,
  type OrderTrace,
  type OrderTraceLite,
  type Side,
} from '@gemel/sdk';
import { loadAccount } from '../keys.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CHAIN_KEYS: readonly ChainKey[] = ['base', 'unichain'];

/** USDC bought on Base in every pair (raw, 6 decimals): 0.3 USDC. */
export const PAIR_QUOTE_IN = 300_000n;
/** Unichain seals a block each whole second: its order goes this long after a boundary, Base's 700 ms after that. */
export const UNICHAIN_OFFSET_MS = 50;
export const BASE_AFTER_UNICHAIN_MS = 700;
/** Quote tolerance under each Gemel order: a quote prices the order alone, a pair clears with its neighbour. */
export const GEMEL_SLIPPAGE_BPS = 400;
/** Stop when the clearing contract holds less than this many wei lREACT, or owes anything. */
export const RC_FLOOR_WEI = 3n * 10n ** 18n;

// ---------------------------------------------------------------- pure pieces (unit-tested)

/** The two legs of a pair: Base buy of `buyQuoteIn` USDC, Unichain sell of the base worth the same at `refPriceX96`. */
export interface PairLegs {
  buy: { chain: 'base'; side: 'buy'; amountIn: bigint };
  sell: { chain: 'unichain'; side: 'sell'; amountIn: bigint };
  refPriceX96: bigint;
}

export function pairLegs(buyQuoteIn: bigint, refPriceX96: bigint): PairLegs {
  if (buyQuoteIn <= 0n || refPriceX96 <= 0n) throw new RangeError('a pair needs a positive size and price');
  return {
    buy: { chain: 'base', side: 'buy', amountIn: buyQuoteIn },
    sell: { chain: 'unichain', side: 'sell', amountIn: (buyQuoteIn * Q96) / refPriceX96 },
    refPriceX96,
  };
}

/** How far apart the two legs' notionals are at the pair's reference price, as a fraction of the buy. */
export function notionalGap(p: PairLegs): number {
  const sellValue = (p.sell.amountIn * p.refPriceX96) / Q96;
  const d = sellValue > p.buy.amountIn ? sellValue - p.buy.amountIn : p.buy.amountIn - sellValue;
  return Number((d * 1_000_000n) / p.buy.amountIn) / 1_000_000;
}

/**
 * What a fill cost against the mid read before sending, in bps, signed against the trader (positive = worse). A buy
 * paid `amountIn` quote for `amountOut` base; a sell gave `amountIn` base for `amountOut` quote.
 */
export function costBps(side: Side, refPriceX96: bigint, amountIn: bigint, amountOut: bigint): number {
  if (amountIn <= 0n || amountOut <= 0n) throw new RangeError('a fill needs positive amounts');
  const exec = side === 'buy' ? (amountIn * Q96) / amountOut : (amountOut * Q96) / amountIn;
  const diff = side === 'buy' ? exec - refPriceX96 : refPriceX96 - exec;
  return Number((diff * 10_000_000_000n) / refPriceX96) / 1_000_000;
}

export interface HookState {
  lastBatchId: bigint;
  lastPriceX96: bigint;
}

/** Null when both hooks report the same batch and price (one pool, no gap); otherwise why the pair cannot stand. */
export function judgeGemelPair(base: HookState, unichain: HookState): string | null {
  if (base.lastBatchId !== unichain.lastBatchId) {
    return `hooks disagree on the last batch (Base ${base.lastBatchId}, Unichain ${unichain.lastBatchId}): the legs did not clear together`;
  }
  if (base.lastPriceX96 !== unichain.lastPriceX96) {
    return `hooks disagree on the last price (Base ${base.lastPriceX96}, Unichain ${unichain.lastPriceX96})`;
  }
  return null;
}

export const liteOf = (t: OrderTrace): OrderTraceLite => ({
  orderId: t.orderId.toString(),
  originTx: t.originTx,
  settleTx: t.settle?.tx ?? null,
  latencyMs: t.latencyMs ?? null,
});

const mean = (xs: number[]): number | null => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);

export function summarize(pairs: ControlSlicePair[], discarded: { index: number; reason: string }[]): ControlSliceResult['summary'] {
  const legs = (f: (p: ControlSlicePair) => [number, number]) => pairs.flatMap((p) => [...f(p)]);
  return {
    keptPairs: pairs.length,
    gemelCostBpsMean: mean(legs((p) => p.gemel.costBps)),
    controlCostBpsMean: mean(legs((p) => p.control.costBps)),
    controlGapBpsMean: mean(pairs.map((p) => p.control.gapBpsAfter)),
    gemelGapBps: 0,
    lpArbLossQuote: pairs.reduce((s, p) => s + BigInt(p.control.arb?.profitQuote ?? '0'), 0n).toString(),
    discardedPairs: discarded.length,
  };
}

// ---------------------------------------------------------------- live run

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message.split('\n')[0]}` : String(e)).slice(0, 240);
const unichainSlot = (ms: number) => Math.ceil((ms - UNICHAIN_OFFSET_MS) / 1000) * 1000 + UNICHAIN_OFFSET_MS;

function gitSha(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
  } catch {
    return 'unknown';
  }
}

interface Env {
  gemel: Gemel;
  read: Record<ChainKey, PublicClient>;
  send: Record<ChainKey, PublicClient>;
}

async function hookState(env: Env, chain: ChainKey): Promise<HookState> {
  const hook = env.gemel.deployment.chains[chain].hook;
  const [lastBatchId, lastPriceX96] = await Promise.all([
    env.read[chain].readContract({ address: hook, abi: gemelHookAbi, functionName: 'lastBatchId' }),
    env.read[chain].readContract({ address: hook, abi: gemelHookAbi, functionName: 'lastPriceX96' }),
  ]);
  return { lastBatchId: BigInt(lastBatchId), lastPriceX96: BigInt(lastPriceX96) };
}

/** The hooks' state after a pair, read again a few times: a public node may trail the block that paid the orders. */
async function judgedHooks(env: Env): Promise<{ reason: string | null; base: HookState; unichain: HookState }> {
  let last: { reason: string | null; base: HookState; unichain: HookState } | undefined;
  for (let i = 0; i < 4; i++) {
    const [base, unichain] = await Promise.all([hookState(env, 'base'), hookState(env, 'unichain')]);
    last = { reason: judgeGemelPair(base, unichain), base, unichain };
    if (!last.reason) return last;
    await sleep(1500);
  }
  return last!;
}

const nextOrderId = (env: Env, chain: ChainKey): Promise<bigint> =>
  env.read[chain]
    .readContract({ address: env.gemel.deployment.chains[chain].hook, abi: gemelHookAbi, functionName: 'nextOrderId' })
    .then((n) => BigInt(n));

/** Swaps on a control pool in a block range, once the read node has the whole range. */
async function swapsOnPool(env: Env, chain: ChainKey, poolId: Hex, from: bigint, to: bigint): Promise<number> {
  for (let i = 0; i < 40; i++) {
    if ((await env.read[chain].getBlockNumber()) >= to) break;
    await sleep(750);
  }
  const logs = await env.read[chain].getLogs({
    address: POOL_MANAGER[chain],
    event: poolManagerSwapEvent[0],
    args: { id: poolId },
    fromBlock: from,
    toBlock: to,
  });
  return logs.length;
}

interface GemelLeg {
  chain: ChainKey;
  side: Side;
  amountIn: bigint;
}

async function gemelPair(env: Env, legs: GemelLeg[], log: (s: string) => void) {
  const { gemel } = env;
  const signed = new Map<ChainKey, { raw: Hex }>();
  const minOuts = await Promise.all(
    legs.map(async (l) => minOutFromQuote(await gemel.quote({ side: l.side, amountIn: l.amountIn }), GEMEL_SLIPPAGE_BPS)),
  );
  for (const [i, l] of legs.entries()) {
    const nonce = await env.send[l.chain].getTransactionCount({ address: gemel.address!, blockTag: 'pending' });
    signed.set(l.chain, { raw: await gemel.signSwap({ chain: l.chain, side: l.side, amountIn: l.amountIn, minOut: minOuts[i], deadline: 0 }, nonce) });
  }
  // Unichain at a second boundary + 50 ms, Base 700 ms later: both blocks land at about the same moment.
  const u = unichainSlot(Date.now() + 500);
  const b = u + BASE_AFTER_UNICHAIN_MS;
  await sleep(u - Date.now());
  const uni = gemel.sendSigned('unichain', signed.get('unichain')!.raw, Date.now());
  await sleep(Math.max(0, b - Date.now()));
  const base = gemel.sendSigned('base', signed.get('base')!.raw, Date.now());
  const [pu, pb] = await Promise.all([uni, base]);
  log(`  gemel orders: base #${pb.orderId} unichain #${pu.orderId}`);
  const watch = { timeoutMs: 120_000, pollMs: 500 };
  const [tb, tu] = await Promise.all([gemel.watchFill('base', pb.orderId, watch), gemel.watchFill('unichain', pu.orderId, watch)]);
  return { tb, tu };
}

export interface RunOptions {
  pairs: number;
  out: string;
  budgetWei: bigint;
  log?: (s: string) => void;
}

export async function runSlice(opts: RunOptions): Promise<ControlSliceResult> {
  const log = opts.log ?? console.log;
  const account = loadAccount('GEMEL_BENCH_KEY');
  const gemel = createGemel({ account });
  const control = loadControl();
  const mk = (c: ChainKey, url: string) => createPublicClient({ chain: CHAINS[c], transport: http(url) }) as PublicClient;
  const env: Env = {
    gemel,
    read: { base: mk('base', readRpcUrl('base')), unichain: mk('unichain', readRpcUrl('unichain')) },
    send: { base: mk('base', sendRpcUrl('base')), unichain: mk('unichain', sendRpcUrl('unichain')) },
  };

  for (const c of CHAIN_KEYS) {
    await gemel.ensureApprovals(c);
    await ensureControlApprovals(c, { account });
  }
  const start = await gemel.status();
  if (start.rc.debt > 0n || start.rc.balance < RC_FLOOR_WEI) throw new Error(`clearing contract holds ${start.rc.balance} wei lREACT with debt ${start.rc.debt}: not running`);
  const startBalance = start.rc.balance;
  const startPrices = await controlPrices({ account });
  log(`gemel reserves ${start.reserves.base} gETH wei / ${start.reserves.quote} USDC raw; control liquidity ${startPrices.base.liquidity}`);

  const pairs: ControlSlicePair[] = [];
  const discarded: { index: number; reason: string }[] = [];
  let stopped: string | undefined;

  for (let i = 0; i < opts.pairs; i++) {
    const st = await gemel.status();
    const spent = startBalance - st.rc.balance;
    if (st.rc.debt > 0n || st.rc.balance < RC_FLOOR_WEI) {
      stopped = `clearing contract at ${st.rc.balance} wei with debt ${st.rc.debt}: stopped before pair ${i}`;
      break;
    }
    if (spent > opts.budgetWei) {
      stopped = `lREACT budget spent (${spent} of ${opts.budgetWei} wei): stopped before pair ${i}`;
      break;
    }
    log(`pair ${i}: rc ${formatUnits(st.rc.balance, 18)} lREACT (spent ${formatUnits(spent, 18)})`);

    try {
      // ------------------------------------------------------ Gemel
      const ref = st.midPriceX96;
      const legs = pairLegs(PAIR_QUOTE_IN, ref);
      const idsBefore = await Promise.all(CHAIN_KEYS.map((c) => nextOrderId(env, c)));
      const { tb, tu } = await gemelPair(env, [legs.buy, legs.sell], log);
      const idsAfter = await Promise.all(CHAIN_KEYS.map((c) => nextOrderId(env, c)));
      const why: string[] = [];
      if (tb.outcome !== 'filled' || tu.outcome !== 'filled') why.push(`gemel orders ended ${tb.outcome}/${tu.outcome}`);
      if (tb.incomplete || tu.incomplete) why.push('gemel trace incomplete');
      if (idsAfter[0] - idsBefore[0] !== 1n || idsAfter[1] - idsBefore[1] !== 1n) why.push('a foreign order reached a Gemel hook during the pair');
      const hooks = await judgedHooks(env);
      if (hooks.reason) why.push(hooks.reason);
      if (why.length === 0 && (tb.batch?.batchId !== tu.batch?.batchId || hooks.base.lastBatchId !== tb.batch?.batchId)) {
        why.push('the hooks agree with each other but not with the orders\' own batch');
      }

      // ------------------------------------------------------ control
      const p0 = await controlPrices({ account });
      const heads = await Promise.all(CHAIN_KEYS.map((c) => env.send[c].getBlockNumber()));
      // The same notional at the pair's reference: the mean of the two pools' prices.
      const cref = (p0.base.priceX96 + p0.unichain.priceX96) / 2n;
      const clegs = pairLegs(PAIR_QUOTE_IN, cref);
      const cb = await controlSwap('base', 'buy', clegs.buy.amountIn, { account });
      const cu = await controlSwap('unichain', 'sell', clegs.sell.amountIn, { account });
      const flags = Object.fromEntries(CHAIN_KEYS.map((c) => [c, baseIsCurrency0(control.chains[c].poolKey, USDC[c])])) as Record<ChainKey, boolean>;
      const gapAfter = gapBps(priceX96FromSqrt(cb.sqrtPriceX96, flags.base), priceX96FromSqrt(cu.sqrtPriceX96, flags.unichain));
      const arb = await controlArbStep({ account });
      const lastBlocks = { base: arb ? await lastBlockOf(env, 'base', cb.block, arb.txs) : cb.block, unichain: arb ? await lastBlockOf(env, 'unichain', cu.block, arb.txs) : cu.block };
      for (const [k, c] of CHAIN_KEYS.entries()) {
        const expected = 1 + (arb ? 1 : 0);
        const seen = await swapsOnPool(env, c, control.chains[c].poolId, heads[k] + 1n, lastBlocks[c]);
        if (seen !== expected) why.push(`${seen} swaps on the ${c} control pool during the pair, expected ${expected}: a foreign swap`);
      }

      if (why.length > 0) {
        discarded.push({ index: i, reason: why.join('; ') });
        log(`  discarded: ${why.join('; ')}`);
        continue;
      }
      const batch = tb.batch!;
      const pair: ControlSlicePair = {
        index: i,
        controlSellBaseIn: clegs.sell.amountIn.toString(),
        sizes: {
          buyQuoteIn: legs.buy.amountIn.toString(),
          sellBaseIn: legs.sell.amountIn.toString(),
          refPriceX96: ref.toString(),
          gemelBuyBaseOut: tb.amountOut.toString(),
          gemelSellQuoteOut: tu.amountOut.toString(),
          controlBuyBaseOut: cb.amountOut.toString(),
          controlSellQuoteOut: cu.amountOut.toString(),
        },
        gemel: {
          base: liteOf(tb),
          uni: liteOf(tu),
          batchId: batch.batchId.toString(),
          priceX96: batch.priceX96.toString(),
          costBps: [costBps('buy', ref, legs.buy.amountIn, tb.amountOut), costBps('sell', ref, legs.sell.amountIn, tu.amountOut)],
        },
        control: {
          baseTx: cb.tx,
          uniTx: cu.tx,
          // Each control leg against its own pool's mid, read before the pair.
          costBps: [costBps('buy', p0.base.priceX96, cb.amountIn, cb.amountOut), costBps('sell', p0.unichain.priceX96, cu.amountIn, cu.amountOut)],
          gapBpsAfter: gapAfter,
          arb: arb ? { txs: arb.txs, profitQuote: arb.profitQuote.toString(), gapBpsAfter: arb.gapBpsAfter } : null,
        },
      };
      pairs.push(pair);
      log(
        `  kept: gemel ${pair.gemel.costBps.map((x) => x.toFixed(1)).join('/')} bps, control ${pair.control.costBps.map((x) => x.toFixed(1)).join('/')} bps, gap ${gapAfter.toFixed(1)} -> ${arb?.gapBpsAfter.toFixed(1) ?? 'n/a'} bps, arb profit ${arb?.profitQuote ?? 0n}`,
      );
    } catch (e) {
      discarded.push({ index: i, reason: `error: ${errText(e)}` });
      log(`  discarded: ${errText(e)}`);
    }
  }

  const end = await gemel.status();
  const orders = (pairs.length + discarded.length) * 2;
  const result = ControlSliceResult.parse({
    schema: 'gemel.controlslice/1',
    generatedAt: new Date().toISOString(),
    gitSha: gitSha(),
    inputs: {
      gitShaMeaning: 'code version that wrote this file',
      pairsRequested: opts.pairs,
      pairsRun: pairs.length + discarded.length,
      stoppedEarly: stopped ?? null,
      lREACTBudgetWei: opts.budgetWei.toString(),
      pairLegs: 'a Base buy of 0.3 USDC and a Unichain sell of the same notional at the mid; Gemel legs co-arrive, control legs run back to back, then one arbitrage step',
      buyQuoteInRaw: PAIR_QUOTE_IN.toString(),
      units: 'USDC raw 6 decimals, gETH wei 18 decimals, priceX96 = USDC raw per gETH wei times 2^96',
      costDefinition: 'bps of the mid read before sending, signed against the trader (positive is worse); Gemel mid = clearing contract reserves quote/base, control mid = that pool\'s slot0 price',
      gapDefinition: '|a - b| over their mean price, in bps',
      lpArbLossDefinition: 'the arbitrageur\'s profit, raw USDC: quote received on the richer pool minus quote paid on the cheaper one, fees included; the control LPs\' net loss',
      feePips: FEE_PIPS,
      depth: {
        gemelReservesAtStart: { base: start.reserves.base.toString(), quote: start.reserves.quote.toString() },
        controlPoolLiquidity: { base: control.chains.base.liquidity.toString(), unichain: control.chains.unichain.liquidity.toString() },
        controlPoolHolds: 'half of Gemel\'s total reserves at deploy time, full range, fee 3000, tick spacing 60, no hook',
        controlPoolIds: { base: control.chains.base.poolId, unichain: control.chains.unichain.poolId },
      },
      gemelSlippageBps: GEMEL_SLIPPAGE_BPS,
      timing: { unichainOffsetMs: UNICHAIN_OFFSET_MS, baseAfterUnichainMs: BASE_AFTER_UNICHAIN_MS },
      keptRule: 'both hooks report the same lastBatchId and lastPriceX96 after the pair, both Gemel orders filled, and no foreign order or swap touched any of the four pools during it',
      lREACT: {
        startWei: startBalance.toString(),
        endWei: end.rc.balance.toString(),
        spentWei: (startBalance - end.rc.balance).toString(),
        perOrderWei: orders > 0 ? ((startBalance - end.rc.balance) / BigInt(orders)).toString() : '0',
      },
      trader: account.address,
      rpc: Object.fromEntries(
        CHAIN_KEYS.flatMap((c) => [
          [c, new URL(readRpcUrl(c)).origin],
          [`${c}Send`, new URL(sendRpcUrl(c)).origin],
        ]),
      ),
      script: relative(root, fileURLToPath(import.meta.url)).split('\\').join('/'),
    },
    pairs,
    discarded,
    summary: summarize(pairs, discarded),
  });
  const out = isAbsolute(opts.out) ? opts.out : join(root, opts.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  log(`wrote ${out}: ${pairs.length} kept, ${discarded.length} discarded`);
  return result;
}

/** The block of the arbitrage leg on `chain`, from its receipt. */
async function lastBlockOf(env: Env, chain: ChainKey, floor: bigint, txs: Hex[]): Promise<bigint> {
  let top = floor;
  for (const hash of txs) {
    for (let i = 0; i < 20; i++) {
      try {
        const r = await env.send[chain].getTransactionReceipt({ hash });
        if (r.blockNumber > top) top = r.blockNumber;
        break;
      } catch {
        await sleep(500);
      }
    }
  }
  return top;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const arg = (name: string, d: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : d);
  const pairs = Number(arg('--pairs', '10'));
  const budget = BigInt(Math.round(Number(arg('--budget-lreact', '1.5')) * 1e6)) * 10n ** 12n;
  runSlice({ pairs, out: arg('--out', 'results/control-slice.json'), budgetWei: budget }).catch((e) => {
    console.error(errText(e));
    process.exit(1);
  });
}
