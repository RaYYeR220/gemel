import { parseArgs } from 'node:util';
import { type ChainKey } from '../../index.ts';
import { fmtGeth, fmtPrice, fmtUnits, fmtUsdc, jsonSafe, type Ctx } from '../format.ts';

export async function statusCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { json: { type: 'boolean' } } });
  const s = await ctx.gemel('main').status();
  if (values.json) {
    ctx.out(jsonSafe(s));
    return 0;
  }
  const rc = s.rc;
  ctx.out(`pool      ${fmtGeth(s.reserves.base)} gETH + ${fmtUsdc(s.reserves.quote)} USDC, mid ${fmtPrice(s.midPriceX96)} USDC/gETH`);
  ctx.out(
    `reactive  batch #${rc.batchId}${rc.paused ? ' PAUSED' : ''}, ${rc.openCount} open, ${rc.restingCount} resting, cron ${rc.cronActive ? 'on' : 'off'}, ` +
      `balance ${fmtUnits(rc.balance, 18, 4)} lREACT${rc.debt > 0n ? `, DEBT ${fmtUnits(rc.debt, 18, 4)}` : ''}`,
  );
  for (const chain of ['base', 'unichain'] as ChainKey[]) {
    const c = s.chains[chain];
    ctx.out(
      `${chain.padEnd(9)} last #${c.lastBatchId} at ${fmtPrice(c.lastPriceX96)}, custody ${fmtGeth(c.custody.base)} gETH + ${fmtUsdc(c.custody.quote)} USDC, ` +
        `owed ${fmtGeth(c.owed.base)} + ${fmtUsdc(c.owed.quote)}, proxy debt ${fmtUnits(c.proxyDebt, 18, 6)}, hook ETH ${fmtUnits(c.hookEth, 18, 6)}`,
    );
  }
  return 0;
}
