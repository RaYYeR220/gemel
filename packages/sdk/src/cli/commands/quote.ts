import { parseArgs } from 'node:util';
import { CliError, fmtOut, fmtPrice, parseAmount, parseInstance, parseSide, type Ctx } from '../format.ts';

export async function quoteCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { instance: { type: 'string' } } });
  const side = parseSide(positionals[0]);
  const amountIn = parseAmount(side, positionals[1]);
  const q = await ctx.gemel(parseInstance(values.instance)).quote({ side, amountIn });
  const unit = side === 'buy' ? 'USDC' : 'gETH';
  ctx.out(`${side} ${positionals[1]} ${unit} -> ${q.filled && q.amountOut > 0n ? fmtOut(side, q.amountOut) : 'no fill'}`);
  ctx.out(`price   ${fmtPrice(q.priceX96)} USDC/gETH`);
  ctx.out(`mode    ${q.mode}`);
  ctx.out(`impact  ${q.impactBps} bps`);
  if (q.belowMinimum) throw new CliError(1, `below the minimum order (${side === 'buy' ? '0.1 USDC' : '0.0001 gETH'}): the hook would not take it`);
  return 0;
}
