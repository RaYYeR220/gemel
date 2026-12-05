import { toDTO, type StateDTO } from '@/lib/dto';
import { cached } from '@/lib/server/cache';
import { errorResponse, ok } from '@/lib/server/http';
import { getGemel } from '@/lib/server/gemel';
import { readScoreboard, readStatus } from '@/lib/server/reads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Asking the zero address's shares returns the pool total alongside. */
const NOBODY = '0x0000000000000000000000000000000000000000';

export async function GET(): Promise<Response> {
  try {
    const [status, board, lp] = await Promise.all([
      readStatus(),
      readScoreboard(),
      // LP shares are a side figure: without them the state is still whole.
      cached('lp-shares', 15_000, () => getGemel().lpShares(NOBODY)).catch(() => undefined),
    ]);
    // Freshness is the status read's alone; the scoreboard (a slower count) carries its own time and never makes the
    // state stale.
    const body: StateDTO = {
      ...toDTO(status.value),
      scoreboard: board.value,
      scoreboardAsOfMs: board.asOfMs,
      ...(board.stale ? { scoreboardStale: true as const } : {}),
      ...(lp ? { totalShares: lp.value.totalShares.toString() } : {}),
      asOfMs: status.asOfMs,
      stale: status.stale,
      ...(status.staleSinceMs !== undefined ? { staleSinceMs: status.staleSinceMs } : {}),
    };
    return ok(body);
  } catch (err) {
    return errorResponse(err, 'state');
  }
}
