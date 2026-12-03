import { ChainKey } from '@gemel/sdk';
import { orderTraceDTO } from '@/lib/dto';
import { cached } from '@/lib/server/cache';
import { BadParam, errorResponse, ok } from '@/lib/server/http';
import { getGemel } from '@/lib/server/gemel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HOUR_MS = 3_600_000;

export async function GET(_req: Request, ctx: { params: Promise<{ chain: string; id: string }> }): Promise<Response> {
  try {
    const { chain: rawChain, id: rawId } = await ctx.params;
    const chain = ChainKey.safeParse(rawChain);
    if (!chain.success) throw new BadParam('chain must be base or unichain');
    if (!/^\d{1,20}$/.test(rawId)) throw new BadParam('order id must be a whole number');
    const id = BigInt(rawId);
    // Filled, refunded and reclaimed orders never change again; anything else is read afresh.
    const r = await cached(
      `order:${chain.data}:${id}`,
      (t) => (!t.incomplete && ['filled', 'refunded', 'reclaimed'].includes(t.outcome) ? HOUR_MS : 500),
      () => getGemel().traceOrder(chain.data, id),
    );
    return ok({
      trace: orderTraceDTO(r.value),
      asOfMs: r.asOfMs,
      stale: r.stale,
      ...(r.staleSinceMs !== undefined ? { staleSinceMs: r.staleSinceMs } : {}),
    });
  } catch (err) {
    return errorResponse(err);
  }
}
