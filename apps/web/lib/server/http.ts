import { NotAnOrder, OrderNotFound } from '@gemel/sdk';
import { NoData } from './cache.ts';
import { logReadFailure } from './log.ts';

export const READ_CACHE = 'public, s-maxage=1, stale-while-revalidate=5';

/** A request parameter that is not acceptable. */
export class BadParam extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadParam';
  }
}

export function ok(body: unknown, cacheControl: string = READ_CACHE): Response {
  return Response.json(body, { headers: { 'Cache-Control': cacheControl } });
}

export function fail(status: number, error: string, detail?: string): Response {
  return Response.json(detail ? { error, detail } : { error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * Maps a read failure to its response: bad parameter 400, unknown order 404, no data at all 503. A 503 or 500 logs
 * its cause chain under `where` (first lines only, URLs cut to their origin); the response never carries it.
 */
export function errorResponse(err: unknown, where = 'api'): Response {
  if (err instanceof BadParam) return fail(400, 'bad-request', err.message);
  if (err instanceof NoData) {
    if (err.cause instanceof OrderNotFound || err.cause instanceof NotAnOrder) return fail(404, 'not-found');
    logReadFailure(`${where} 503`, err);
    return fail(503, 'rpc-unavailable');
  }
  logReadFailure(`${where} 500`, err);
  return fail(500, 'internal');
}

export function intParam(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new BadParam('limit must be a whole number');
  return Math.min(max, Math.max(min, Number(raw)));
}
