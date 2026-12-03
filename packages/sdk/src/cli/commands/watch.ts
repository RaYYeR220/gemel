import { parseArgs } from 'node:util';
import { Q96, explorerTx, type BatchView, type ChainKey } from '../../index.ts';
import { CliError, fmtPrice, fmtUsdc, parseChain, type Ctx } from '../format.ts';
import { printOutcome } from './swap.ts';

const count = (b: BatchView, chain: ChainKey): number => b.orders.filter((o) => o.chain === chain).length;

/** `#<id>  <price>  base <n> · unichain <n>  netted <q>  amm <q>  filled <f>`: quote amounts in USDC. */
export function batchLine(b: BatchView): string {
  const sellQuote = (b.sellBaseIn * b.priceX96) / Q96;
  const netted = b.buyQuoteIn < sellQuote ? b.buyQuoteIn : sellQuote;
  const amm = b.ammQuoteDelta < 0n ? -b.ammQuoteDelta : b.ammQuoteDelta;
  return `#${b.batchId}  ${fmtPrice(b.priceX96)}  base ${count(b, 'base')} · unichain ${count(b, 'unichain')}  netted ${fmtUsdc(netted)}  amm ${fmtUsdc(amm)}  filled ${b.filled}`;
}

export async function watchCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { chain: { type: 'string' }, count: { type: 'string' }, poll: { type: 'string' } },
  });
  const only = values.chain === undefined ? undefined : parseChain(values.chain);
  const stopAfter = values.count === undefined ? Infinity : Number(values.count);
  if (!(stopAfter >= 1)) throw new CliError(1, '--count must be a positive number');
  const pollMs = values.poll === undefined ? 2000 : Number(values.poll);
  if (!Number.isInteger(pollMs) || pollMs < 500) throw new CliError(1, '--poll must be a whole number of milliseconds, at least 500');
  const gemel = ctx.gemel('main');
  let last = -1n;
  let printed = 0;
  for (;;) {
    const batches = (await gemel.recentBatches(last < 0n ? 3 : 10)).filter((b) => last < 0n || b.batchId > last);
    for (const b of [...batches].sort((x, y) => (x.batchId < y.batchId ? -1 : 1))) {
      last = b.batchId > last ? b.batchId : last;
      if (only && count(b, only) === 0) continue;
      ctx.out(batchLine(b));
      if (++printed >= stopAfter) return 0;
    }
    if (last < 0n) last = 0n;
    await ctx.sleep(pollMs);
  }
}

export async function traceCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { chain: { type: 'string' } } });
  const chain = parseChain(values.chain);
  const id = positionals[0];
  if (id === undefined || !/^\d+$/.test(id)) throw new CliError(1, 'usage: gemel trace --chain <base|unichain> <orderId>');
  const t = await ctx.gemel('main').traceOrder(chain, BigInt(id));
  ctx.out(`order     #${t.orderId} on ${chain}, ${t.isBuy ? 'buy' : 'sell'}`);
  ctx.out(`placed    ${explorerTx(chain, t.originTx)}`);
  if (t.batch) ctx.out(`cleared   batch #${t.batch.batchId} at ${fmtPrice(t.batch.priceX96)} USDC/gETH${t.batch.crossChain ? ' (cross-chain)' : ''}`);
  printOutcome(t, ctx);
  return 0;
}
