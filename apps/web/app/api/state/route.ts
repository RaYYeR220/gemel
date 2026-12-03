import { toDTO, type StateDTO } from '@/lib/dto';
import { cached } from '@/lib/server/cache';
import { errorResponse, ok } from '@/lib/server/http';
import { getGemel } from '@/lib/server/gemel';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Asking the zero address's shares returns the pool total alongside. */
const NOBODY = '0x0000000000000000000000000000000000000000';

export async function GET(): Promise<Response> {
  try {
    const g = getGemel();
    const [status, board, lp] = await Promise.all([
      cached('state', 1000, () => g.status()),
      cached('scoreboard', 15_000, () => g.scoreboard()),
      // LP shares are a side figure: without them the state is still whole.
      cached('lp-shares', 15_000, () => g.lpShares(NOBODY)).catch(() => undefined),
    ]);
    const stale = status.stale || board.stale;
    const since = [status.staleSinceMs, board.staleSinceMs].filter((x): x is number => x !== undefined);
    const body: StateDTO = {
      ...toDTO(status.value),
      scoreboard: board.value,
      ...(lp ? { totalShares: lp.value.totalShares.toString() } : {}),
      asOfMs: Math.min(status.asOfMs, board.asOfMs),
      stale,
      ...(since.length ? { staleSinceMs: Math.min(...since) } : {}),
    };
    return ok(body);
  } catch (err) {
    return errorResponse(err);
  }
}
