import type { Address } from 'viem';
import { gemelClearingAbi, gemelHookAbi, payableAbi } from '../abi/index.ts';
import { CALLBACK_PROXY, FEE_PIPS, REACTIVE_SYSTEM } from '../constants.ts';
import { priceFromTotals } from '../math/batchMath.ts';
import type { ChainKey } from '../results.ts';
import { CHAIN_INDEX } from '../types.ts';
import { CHAIN_KEYS, type ReadContext } from './context.ts';
import type { ChainStatus, GemelStatus } from './types.ts';

const BASE = 0;
const QUOTE = 1;

async function chainStatus(ctx: ReadContext, chain: ChainKey): Promise<ChainStatus> {
  const client = ctx.clients[chain];
  const lasna = ctx.clients.lasna;
  const hook = ctx.deployment.chains[chain].hook;
  const rc = ctx.deployment.lasna.rc;
  const idx = CHAIN_INDEX[chain];
  const h = <F extends 'lastPriceX96' | 'lastBatchId' | 'custody' | 'owed'>(functionName: F, args?: readonly [number]) =>
    client.readContract({ address: hook, abi: gemelHookAbi, functionName, args } as never) as Promise<bigint>;
  const r = (functionName: 'custodyOf' | 'deficitOf', asset: number) =>
    lasna.readContract({ address: rc, abi: gemelClearingAbi, functionName, args: [idx, asset] }) as Promise<bigint>;
  const [lastPriceX96, lastBatchId, cBase, cQuote, oBase, oQuote, fBase, fQuote, dBase, dQuote, proxyDebt, hookEth] =
    await Promise.all([
      h('lastPriceX96'),
      h('lastBatchId'),
      h('custody', [BASE]),
      h('custody', [QUOTE]),
      h('owed', [BASE]),
      h('owed', [QUOTE]),
      r('custodyOf', BASE),
      r('custodyOf', QUOTE),
      r('deficitOf', BASE),
      r('deficitOf', QUOTE),
      client.readContract({ address: CALLBACK_PROXY[chain], abi: payableAbi, functionName: 'debt', args: [hook] }),
      client.getBalance({ address: hook }),
    ]);
  return {
    lastPriceX96,
    lastBatchId: BigInt(lastBatchId),
    custody: { base: cBase, quote: cQuote },
    owed: { base: oBase, quote: oQuote },
    mirror: { free: { base: fBase, quote: fQuote }, deficit: { base: dBase, quote: dQuote } },
    proxyDebt,
    hookEth,
  };
}

/** The pool at this moment: the curve, the clearing contract's queue and funds, and each chain's hook. */
export async function status(ctx: ReadContext): Promise<GemelStatus> {
  const lasna = ctx.clients.lasna;
  const rc: Address = ctx.deployment.lasna.rc;
  const v = <T>(functionName: string) => lasna.readContract({ address: rc, abi: gemelClearingAbi, functionName } as never) as Promise<T>;
  const [reserves, batchId, batchBlocks, paused, openCount, restingCount, cronActive, outboxLive, balance, debt, base, unichain] =
    await Promise.all([
      v<readonly [bigint, bigint]>('reserves'),
      v<bigint>('batchId'),
      v<number>('batchBlocks'),
      v<boolean>('paused'),
      v<bigint>('openCount'),
      v<bigint>('restingCount'),
      v<boolean>('cronActive'),
      v<bigint>('outboxLive'),
      lasna.getBalance({ address: rc }),
      lasna.readContract({ address: REACTIVE_SYSTEM, abi: payableAbi, functionName: 'debt', args: [rc] }),
      chainStatus(ctx, CHAIN_KEYS[0]),
      chainStatus(ctx, CHAIN_KEYS[1]),
    ]);
  const [rb, rq] = reserves;
  return {
    reserves: { base: rb, quote: rq },
    midPriceX96: rb === 0n || rq === 0n ? 0n : priceFromTotals(0n, 0n, rb, rq, FEE_PIPS),
    rc: {
      address: rc,
      batchId: BigInt(batchId),
      batchBlocks: Number(batchBlocks),
      paused,
      openCount,
      restingCount,
      cronActive,
      outboxLive: BigInt(outboxLive),
      balance,
      debt,
    },
    chains: { base, unichain },
  };
}
