import { parseArgs } from 'node:util';
import { explorerTx } from '../../index.ts';
import { CliError, GETH_DECIMALS, USDC_DECIMALS, parseChain, parseDecimal, takeKey, type Ctx } from '../format.ts';

const optional = (text: string | undefined, decimals: number, what: string): bigint | undefined =>
  text === undefined || /^0(\.0+)?$/.test(text) ? (text === undefined ? undefined : 0n) : parseDecimal(text, decimals, what);

export async function lpCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      chain: { type: 'string' },
      base: { type: 'string' },
      quote: { type: 'string' },
      shares: { type: 'string' },
      'min-base': { type: 'string' },
      'min-quote': { type: 'string' },
    },
  });
  const action = positionals[0];
  if (action !== 'deposit' && action !== 'withdraw') throw new CliError(1, 'usage: gemel lp deposit|withdraw --chain <base|unichain> ...');
  const chain = parseChain(values.chain);

  if (action === 'deposit') {
    const base = optional(values.base, GETH_DECIMALS, '--base') ?? 0n;
    const quote = optional(values.quote, USDC_DECIMALS, '--quote') ?? 0n;
    if (base === 0n && quote === 0n) throw new CliError(1, 'a deposit needs --base <gETH>, --quote <USDC> or both');
    const gemel = ctx.gemel('main', takeKey(ctx.env));
    const tx = await gemel.deposit(chain, base, quote);
    ctx.out(`deposit   sent on ${chain}; shares are minted on Reactive`);
    ctx.out(`tx        ${explorerTx(chain, tx)}`);
    return 0;
  }

  const shares = parseDecimal(values.shares, GETH_DECIMALS, '--shares');
  const minBase = optional(values['min-base'], GETH_DECIMALS, '--min-base') ?? 0n;
  const minQuote = optional(values['min-quote'], USDC_DECIMALS, '--min-quote') ?? 0n;
  const gemel = ctx.gemel('main', takeKey(ctx.env));
  const tx = await gemel.requestWithdraw(chain, shares, minBase, minQuote);
  ctx.out(`withdraw  requested on ${chain}; paid out once the clearing settles it`);
  ctx.out(`tx        ${explorerTx(chain, tx)}`);
  return 0;
}
