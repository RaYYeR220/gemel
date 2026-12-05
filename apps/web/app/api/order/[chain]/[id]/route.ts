import { ChainKey, OrderNotFound } from '@gemel/sdk';
import { orderTraceDTO } from '@/lib/dto';
import { NoData, cached, isKnownMissing, rememberMissing } from '@/lib/server/cache';
import { BadParam, errorResponse, fail, ok } from '@/lib/server/http';
import { getGemel } from '@/lib/server/gemel';
import { readScoreboard } from '@/lib/server/reads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HOUR_MS = 3_600_000;
const MAX_ORDER_ID = 18446744073709551615n;
/** Order ids count up from 1 on each hook, so none exceeds the total placed (plus slack for a stale count). */
const ID_SLACK = 100n;

export async function GET(_req: Request, ctx: { params: Promise<{ chain: string; id: string }> }): Promise<Response> {
  try {
    const { chain: rawChain, id: rawId } = await ctx.params;
    const chain = ChainKey.safeParse(rawChain);
    if (!chain.success) throw new BadParam('chain must be base or unichain');
    if (!/^\d{1,20}$/.test(rawId)) throw new BadParam('order id must be a whole number');
    const id = BigInt(rawId);
    if (id > MAX_ORDER_ID) throw new BadParam('order id out of range');
    const key = `order:${chain.data}:${id}`;
    if (isKnownMissing(key)) return fail(404, 'not-found');

    // An id beyond anything placed cannot exist: answer without a trace read. If the count is unavailable, trace.
    const board = await readScoreboard().catch(() => undefined);
    if (board && id > BigInt(board.value.orders) + ID_SLACK) return fail(404, 'not-found');

    // Filled, refunded and reclaimed orders never change again; anything else is read afresh.
    let r;
    try {
      r = await cached(
        key,
        (t) => (!t.incomplete && ['filled', 'refunded', 'reclaimed'].includes(t.outcome) ? HOUR_MS : 500),
        () => getGemel().traceOrder(chain.data, id),
      );
    } catch (err) {
      // Unknown ids are remembered in their own small map, never in the shared cache.
      if (err instanceof NoData && err.cause instanceof OrderNotFound) {
        rememberMissing(key);
        return fail(404, 'not-found');
      }
      throw err;
    }
    return ok({
      trace: orderTraceDTO(r.value),
      asOfMs: r.asOfMs,
      stale: r.stale,
      ...(r.staleSinceMs !== undefined ? { staleSinceMs: r.staleSinceMs } : {}),
    });
  } catch (err) {
    return errorResponse(err, 'order');
  }
}
