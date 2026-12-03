import { ChainKey, OrderNotFound, type OrderTrace } from '@gemel/sdk';
import { orderTraceDTO } from '@/lib/dto';
import { cached } from '@/lib/server/cache';
import { BadParam, errorResponse, fail, ok } from '@/lib/server/http';
import { getGemel } from '@/lib/server/gemel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HOUR_MS = 3_600_000;
const MISSING_MS = 10_000;
const MAX_ORDER_ID = 18446744073709551615n;

type Looked = { trace: OrderTrace } | { missing: true };

export async function GET(_req: Request, ctx: { params: Promise<{ chain: string; id: string }> }): Promise<Response> {
  try {
    const { chain: rawChain, id: rawId } = await ctx.params;
    const chain = ChainKey.safeParse(rawChain);
    if (!chain.success) throw new BadParam('chain must be base or unichain');
    if (!/^\d{1,20}$/.test(rawId)) throw new BadParam('order id must be a whole number');
    const id = BigInt(rawId);
    if (id > MAX_ORDER_ID) throw new BadParam('order id out of range');
    // Filled, refunded and reclaimed orders never change again; anything else is read afresh.
    // An unknown id is remembered briefly so random ids cannot turn into endless RPC reads.
    const r = await cached<Looked>(
      `order:${chain.data}:${id}`,
      (v) =>
        'missing' in v
          ? MISSING_MS
          : !v.trace.incomplete && ['filled', 'refunded', 'reclaimed'].includes(v.trace.outcome)
            ? HOUR_MS
            : 500,
      async () => {
        try {
          return { trace: await getGemel().traceOrder(chain.data, id) };
        } catch (err) {
          if (err instanceof OrderNotFound) return { missing: true };
          throw err;
        }
      },
    );
    if ('missing' in r.value) return fail(404, 'not-found');
    return ok({
      trace: orderTraceDTO(r.value.trace),
      asOfMs: r.asOfMs,
      stale: r.stale,
      ...(r.staleSinceMs !== undefined ? { staleSinceMs: r.staleSinceMs } : {}),
    });
  } catch (err) {
    return errorResponse(err);
  }
}
