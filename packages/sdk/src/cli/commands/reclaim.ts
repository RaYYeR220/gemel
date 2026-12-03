import { explorerTx } from '../../index.ts';
import { parseArgs } from 'node:util';
import { CliError, parseChain, takeKey, type Ctx } from '../format.ts';

export async function reclaimCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { chain: { type: 'string' } } });
  const chain = parseChain(values.chain);
  const id = positionals[0];
  if (id === undefined || !/^\d+$/.test(id)) throw new CliError(1, 'usage: gemel reclaim --chain <base|unichain> <orderId>');
  const gemel = ctx.gemel('main', takeKey(ctx.env));
  const tx = await gemel.reclaim(chain, BigInt(id));
  ctx.out(`reclaim   order #${id} on ${chain}`);
  ctx.out(`tx        ${explorerTx(chain, tx)}`);
  return 0;
}
