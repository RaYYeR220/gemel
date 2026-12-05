import { moveDTO } from '@/lib/dto';
import { errorResponse, intParam, ok } from '@/lib/server/http';
import { readMoves } from '@/lib/server/reads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  try {
    const limit = intParam(new URL(req.url).searchParams.get('limit'), 20, 1, 50);
    const r = await readMoves(limit);
    return ok({
      moves: r.value.slice(0, limit).map(moveDTO),
      asOfMs: r.asOfMs,
      stale: r.stale,
      ...(r.staleSinceMs !== undefined ? { staleSinceMs: r.staleSinceMs } : {}),
    });
  } catch (err) {
    return errorResponse(err, 'moves');
  }
}
