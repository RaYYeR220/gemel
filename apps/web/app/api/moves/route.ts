import { moveDTO } from '@/lib/dto';
import { cached } from '@/lib/server/cache';
import { errorResponse, intParam, ok } from '@/lib/server/http';
import { getGemel } from '@/lib/server/gemel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  try {
    const limit = intParam(new URL(req.url).searchParams.get('limit'), 20, 1, 50);
    const r = await cached(`moves:${limit}`, 2000, () => getGemel().inventoryMoves(limit));
    return ok({
      moves: r.value.slice(0, limit).map(moveDTO),
      asOfMs: r.asOfMs,
      stale: r.stale,
      ...(r.staleSinceMs !== undefined ? { staleSinceMs: r.staleSinceMs } : {}),
    });
  } catch (err) {
    return errorResponse(err);
  }
}
