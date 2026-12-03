import { parseArgs } from 'node:util';
import { LIMIT_MAX_TTL, MIN_BUY_IN, MIN_SELL_IN, explorerTx, latencySample, type OrderTrace } from '../../index.ts';
import { CliError, decimalsOut, fmtOut, parseAddress, parseAmount, parseChain, parseDecimal, parseSide, takeKey, type Ctx } from '../format.ts';

const MINIMUM_TEXT = { buy: '0.1 USDC', sell: '0.0001 gETH' } as const;

/** One line for how an order ended, then its numbers. */
export function printOutcome(t: OrderTrace, ctx: Pick<Ctx, 'out'>): void {
  const side = t.isBuy ? 'buy' : 'sell';
  ctx.out(`outcome   ${t.outcome}${t.incomplete ? ' (trace incomplete)' : ''}`);
  if (t.incomplete) {
    ctx.out('          a leg was not served yet; run `gemel trace` again for the full timing');
    return;
  }
  if (t.outcome === 'filled') ctx.out(`amount    ${fmtOut(side, t.amountOut)}`);
  const latency = latencySample(t);
  if (latency !== undefined) ctx.out(`latency   ${(latency / 1000).toFixed(1)} s (+/- ${t.resolutionMs} ms)`);
  if (t.refundLatencyMs !== undefined) ctx.out(`refund in ${(t.refundLatencyMs / 1000).toFixed(1)} s`);
  if (t.skips > 0) ctx.out(`skipped   ${t.skips} settlement item${t.skips === 1 ? '' : 's'} before this one paid`);
  if (t.settle) ctx.out(`settled   ${explorerTx(t.chain, t.settle.tx)}`);
}

export async function swapCommand(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      chain: { type: 'string' },
      'min-out': { type: 'string' },
      'limit-ttl': { type: 'string' },
      recipient: { type: 'string' },
      'no-wait': { type: 'boolean' },
    },
  });
  const side = parseSide(positionals[0]);
  const chain = parseChain(values.chain);
  const amountIn = parseAmount(side, positionals[1]);
  if (amountIn < (side === 'buy' ? MIN_BUY_IN : MIN_SELL_IN)) {
    throw new CliError(1, `${side} of ${positionals[1]} is below the ${MINIMUM_TEXT[side]} minimum order`);
  }
  const minOut = values['min-out'] === undefined ? undefined : parseDecimal(values['min-out'], decimalsOut(side), '--min-out');
  let deadline: number | undefined;
  if (values['limit-ttl'] !== undefined) {
    const ttl = Number(values['limit-ttl']);
    if (!Number.isInteger(ttl) || ttl <= 0 || ttl > LIMIT_MAX_TTL) throw new CliError(1, `--limit-ttl must be a whole number of seconds from 1 to ${LIMIT_MAX_TTL}`);
    deadline = Math.floor(ctx.now() / 1000) + ttl;
  }
  const recipient = values.recipient === undefined ? undefined : parseAddress(values.recipient, '--recipient');
  const account = takeKey(ctx.env);

  const gemel = ctx.gemel('main', account);
  const approvals = await gemel.ensureApprovals(chain);
  if (approvals.length) ctx.out(`approvals  ${approvals.length} sent on ${chain}`);
  const placed = await gemel.swap({ side, chain, amountIn, minOut, deadline, recipient });
  ctx.out(`order     #${placed.orderId} on ${chain}`);
  ctx.out(`tx        ${explorerTx(chain, placed.txHash)}`);
  if (values['no-wait']) return 0;
  ctx.out('waiting for the fill ...');
  const trace = await gemel.watchFill(chain, placed.orderId);
  printOutcome(trace, ctx);
  return trace.outcome === 'filled' ? 0 : 1;
}
