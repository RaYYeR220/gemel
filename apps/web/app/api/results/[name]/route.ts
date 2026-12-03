import { fail } from '@/lib/server/http';
import { isResultName, readResult } from '@/lib/server/results';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, ctx: { params: Promise<{ name: string }> }): Promise<Response> {
  const { name } = await ctx.params;
  if (!isResultName(name)) return fail(404, 'unknown');
  const text = readResult(name);
  if (text === undefined) return fail(404, 'not-measured');
  return new Response(text, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' } });
}
