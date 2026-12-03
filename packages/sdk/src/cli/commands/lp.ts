import { parseArgs } from 'node:util';
import { explorerTx, type Gemel } from '../../index.ts';
import { CliError, GETH_DECIMALS, USDC_DECIMALS, fmtGeth, fmtUsdc, parseAddress, parseChain, parseDecimal, takeKey, type Ctx } from '../format.ts';

const optional = (text: string | undefined, decimals: number, what: string): bigint | undefined =>
  text === undefined ? undefined : /^0(\.0+)?$/.test(text) ? 0n : parseDecimal(text, decimals, what);

/** Pool fraction as a percentage with 4 places, from raw shares. */
const pct = (shares: bigint, total: bigint): string => {
  if (total === 0n) return '0';
  const bp = (shares * 10n ** 6n) / total; // millionths -> 4-dp percent
  return `${bp / 10_000n}.${(bp % 10_000n).toString().padStart(4, '0')}`;
};

async function sharesCommand(values: { address?: string }, ctx: Ctx): Promise<number> {
  let lp;
  if (values.address !== undefined) lp = parseAddress(values.address, '--address');
  else if (ctx.env.GEMEL_TRADER_KEY) lp = takeKey(ctx.env).address;
  else throw new CliError(1, 'pass --address <0x...> or set GEMEL_TRADER_KEY');
  const s = await ctx.gemel('main').lpShares(lp);
  const base = s.totalShares === 0n ? 0n : (s.shares * s.reserves.base) / s.totalShares;
  const quote = s.totalShares === 0n ? 0n : (s.shares * s.reserves.quote) / s.totalShares;
  ctx.out(`lp        ${lp}`);
  ctx.out(`shares    ${s.shares} of ${s.totalShares} (raw units)`);
  ctx.out(`pool      ${pct(s.shares, s.totalShares)}%`);
  ctx.out(`value     ${fmtGeth(base)} gETH + ${fmtUsdc(quote)} USDC`);
  return 0;
}

/** Shares to redeem: all, a percentage of the holding, or a raw count; never zero, never more than held. */
async function sharesToWithdraw(values: { all?: boolean; percent?: string; shares?: string }, gemel: Gemel, lp: `0x${string}`): Promise<bigint> {
  const given = [values.all, values.percent, values.shares].filter((v) => v !== undefined).length;
  if (given !== 1) throw new CliError(1, 'withdraw takes exactly one of --all, --percent <1-100> or --shares <raw integer>');
  let held: bigint;
  try {
    held = (await gemel.lpShares(lp)).shares;
  } catch (e) {
    throw new CliError(1, `could not read your shares from Reactive: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
  }
  let shares: bigint;
  if (values.all) shares = held;
  else if (values.percent !== undefined) {
    if (!/^\d+$/.test(values.percent) || Number(values.percent) < 1 || Number(values.percent) > 100) throw new CliError(1, '--percent must be a whole number from 1 to 100');
    shares = (held * BigInt(values.percent)) / 100n;
  } else {
    if (!/^\d+$/.test(values.shares!)) throw new CliError(1, '--shares must be a raw integer (see `gemel lp shares`)');
    shares = BigInt(values.shares!);
  }
  if (shares === 0n) throw new CliError(1, held === 0n ? 'this address holds no shares' : 'that amount rounds to zero shares');
  if (shares > held) throw new CliError(1, `${shares} shares is more than the ${held} held`);
  return shares;
}

export async function lpCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      chain: { type: 'string' },
      base: { type: 'string' },
      quote: { type: 'string' },
      shares: { type: 'string' },
      all: { type: 'boolean' },
      percent: { type: 'string' },
      address: { type: 'string' },
      'min-base': { type: 'string' },
      'min-quote': { type: 'string' },
    },
  });
  const action = positionals[0];
  if (action === 'shares') return sharesCommand(values, ctx);
  if (action !== 'deposit' && action !== 'withdraw') throw new CliError(1, 'usage: gemel lp deposit|withdraw|shares ...');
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

  const minBase = optional(values['min-base'], GETH_DECIMALS, '--min-base') ?? 0n;
  const minQuote = optional(values['min-quote'], USDC_DECIMALS, '--min-quote') ?? 0n;
  const account = takeKey(ctx.env);
  const gemel = ctx.gemel('main', account);
  const shares = await sharesToWithdraw(values, gemel, account.address);
  const tx = await gemel.requestWithdraw(chain, shares, minBase, minQuote);
  ctx.out(`withdraw  ${shares} shares requested on ${chain}; paid out once the clearing settles it`);
  ctx.out(`tx        ${explorerTx(chain, tx)}`);
  return 0;
}
