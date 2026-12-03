import { cached } from '@/lib/server/cache';
import { defaultDeps, demoButtons } from '@/lib/server/demo/handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** What each demo button would do now, and why any is off. Reads only; nothing is signed. */
export async function GET(): Promise<Response> {
  const d = defaultDeps();
  try {
    const r = await cached('demo:buttons', 3000, () => demoButtons(d));
    // The day's order count is the limiter's own, never a cached copy.
    const body = { ...r.value, limits: { ...r.value.limits, ordersToday: d.limiter.ordersToday(d.now()) } };
    return Response.json(body, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json({ error: 'rpc-unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
