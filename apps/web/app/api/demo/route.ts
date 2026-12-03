import { cached } from '@/lib/server/cache';
import { defaultDeps, demoButtons } from '@/lib/server/demo/handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** What each demo button would do now, and why any is off. Reads only; nothing is signed. */
export async function GET(): Promise<Response> {
  try {
    const r = await cached('demo:buttons', 3000, () => demoButtons(defaultDeps()));
    return Response.json(r.value, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return Response.json({ error: 'rpc-unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
