import { batchDTO } from '@/lib/dto';
import { cached } from '@/lib/server/cache';
import { errorResponse, intParam, ok } from '@/lib/server/http';
import { getGemel } from '@/lib/server/gemel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  try {
    const limit = intParam(new URL(req.url).searchParams.get('limit'), 20, 1, 50);
    const r = await cached(`batches:${limit}`, 1000, () => getGemel().recentBatches(limit));
    return ok({
      batches: r.value.slice(0, limit).map(batchDTO),
      asOfMs: r.asOfMs,
      stale: r.stale,
      ...(r.staleSinceMs !== undefined ? { staleSinceMs: r.staleSinceMs } : {}),
    });
  } catch (err) {
    return errorResponse(err);
  }
}
