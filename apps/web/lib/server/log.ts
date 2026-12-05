/** An error's name and first line, with anything key-shaped masked: enough for a server log, never for a response. */
export function redact(err: unknown): string {
  const line = err instanceof Error ? `${err.name}: ${err.message.split('\n')[0]}` : 'unknown error';
  return line.replace(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, (m) => `${m.slice(0, 6)}…`).slice(0, 200);
}

/** Every URL in `s` cut to its origin: a key in a path, query or userinfo never reaches a log. */
export const originsOnly = (s: string): string =>
  s.replace(/\bhttps?:\/\/[^\s"'<>()|]+/gi, (u) => {
    try {
      return new URL(u).origin;
    } catch {
      return '(url)';
    }
  });

/**
 * One log line for a failed read: each error down the cause chain as its redacted first line, plus the HTTP status,
 * endpoint origin and first line of details a viem error carries (its first line alone says only "HTTP request failed").
 */
export function describeError(err: unknown): string {
  const parts: string[] = [];
  let e: unknown = err;
  for (let depth = 0; e && depth < 4; depth++) {
    const o = e as { status?: unknown; url?: unknown; details?: unknown; cause?: unknown };
    let line = redact(e);
    if (typeof o.status === 'number') line += ` [status ${o.status}]`;
    if (typeof o.url === 'string') line += ` [${o.url}]`;
    if (typeof o.details === 'string' && o.details && !line.includes(o.details.split('\n')[0])) {
      line += ` [${o.details.split('\n')[0].slice(0, 160)}]`;
    }
    parts.push(line);
    e = o.cause;
  }
  return originsOnly(parts.join(' <- ')).slice(0, 600);
}

const lastLogged = new Map<string, number>();

/** Logs a failed read under `what`, at most once per 10 s per `what`, so a hot loop never floods the logs. */
export function logReadFailure(what: string, err: unknown, now: number = Date.now()): void {
  const last = lastLogged.get(what);
  if (last !== undefined && now - last < 10_000) return;
  lastLogged.set(what, now);
  if (lastLogged.size > 200) lastLogged.delete(lastLogged.keys().next().value as string);
  console.error(`[gemel] ${what}: ${describeError(err)}`);
}
