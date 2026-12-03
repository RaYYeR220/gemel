import { clientIp } from '@/lib/server/demo/limits';
import { defaultDeps, handleDemo, isDemoAction } from '@/lib/server/demo/handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** One demo click: the action is signed and sent by the server's demo signer, within the caps. */
export async function POST(req: Request, ctx: { params: Promise<{ action: string }> }): Promise<Response> {
  const { action } = await ctx.params;
  if (!isDemoAction(action)) return Response.json({ error: 'not-found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  // A browser marks a request from another site; those never reach the signer.
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') {
    return Response.json({ error: 'forbidden' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  return handleDemo(action, clientIp(req.headers), defaultDeps());
}
