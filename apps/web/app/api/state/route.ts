import { toDTO, type StateDTO } from '@/lib/dto';
import { cached } from '@/lib/server/cache';
import { errorResponse, ok } from '@/lib/server/http';
import { getGemel } from '@/lib/server/gemel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  try {
    const g = getGemel();
    const [status, board] = await Promise.all([
      cached('state', 1000, () => g.status()),
      cached('scoreboard', 15_000, () => g.scoreboard()),
    ]);
    const stale = status.stale || board.stale;
    const since = [status.staleSinceMs, board.staleSinceMs].filter((x): x is number => x !== undefined);
    const body: StateDTO = {
      ...toDTO(status.value),
      scoreboard: board.value,
      asOfMs: Math.min(status.asOfMs, board.asOfMs),
      stale,
      ...(since.length ? { staleSinceMs: Math.min(...since) } : {}),
    };
    return ok(body);
  } catch (err) {
    return errorResponse(err);
  }
}
