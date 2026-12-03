import { formatLog, numberToHex, type Address, type Client, type Hex, type Log, type RpcLog } from 'viem';

/** A log filter over an inclusive block range. `topics` entries: one topic, any of several, or null for any. */
export interface LogQuery {
  address?: Address | Address[];
  topics?: (Hex | Hex[] | null)[];
  fromBlock: bigint;
  toBlock: bigint;
}

export interface ChunkOptions {
  /** Widest window one `eth_getLogs` asks for; below the endpoint's cap. */
  maxRange: bigint;
  /** Windows fetched at once (default 1). */
  concurrency?: number;
}

/** Most times a scan halves its window after the endpoint refuses a range. */
export const MAX_HALVINGS = 6;

/** The endpoint still refused the range after every halving. */
export class LogRangeError extends Error {
  constructor(public readonly fromBlock: bigint, public readonly toBlock: bigint, cause: unknown) {
    super(`eth_getLogs refused [${fromBlock}, ${toBlock}] even after ${MAX_HALVINGS} halvings`, { cause });
    this.name = 'LogRangeError';
  }
}

// What endpoints answer when a getLogs range is too wide, by provider: Base ("eth_getLogs is limited to a 200
// range"; QuickNode writes "10,000"), Unichain ("block range greater than 1000 max"), publicnode ("exceed maximum
// block range: 50000"), Lasna ("getLogs request exceeded max allowed range"), Infura ("query returned more than 10000
// results"), Alchemy ("Log response size exceeded"), geth-style nodes ("block range too large", "block range is too
// wide", "block range limit exceeded"). Anything else, a rate limit included, is not a range problem.
const RANGE_LIMIT = new RegExp(
  [
    String.raw`limited to an? [\d,]+ (?:block )?range`,
    String.raw`block range greater than [\d,]+ max`,
    String.raw`exceed(?:s|ed)? (?:the )?maximum block range`,
    String.raw`exceeded max(?:imum)? allowed range`,
    String.raw`query returned more than [\d,]+ results`,
    String.raw`log response size exceeded`,
    String.raw`block range (?:is )?too (?:large|wide|big)`,
    String.raw`block range limit exceeded`,
  ].join('|'),
  'i',
);

function errorText(e: unknown, depth = 0): string {
  if (!e || typeof e !== 'object' || depth > 5) return typeof e === 'string' ? e : '';
  const o = e as { message?: unknown; details?: unknown; shortMessage?: unknown; data?: unknown; cause?: unknown };
  const parts = [o.message, o.details, o.shortMessage].filter((x): x is string => typeof x === 'string');
  if (o.data && typeof o.data === 'object') parts.push(errorText(o.data, depth + 1));
  if (o.cause) parts.push(errorText(o.cause, depth + 1));
  return parts.join(' | ');
}

/** Whether an `eth_getLogs` failure says the block range (or the result it implies) was too large. */
export function isRangeLimitError(e: unknown): boolean {
  return RANGE_LIMIT.test(errorText(e));
}

// A balanced endpoint can answer from a node a block or two behind the one that told us the head: it then refuses a
// range ending past its own head as invalid params, or does not know the block yet. Ask again, shortly.
const TRAILING_NODE = /invalid param|header not found|unknown block|block not found|not yet|future block|after (?:the )?(?:last|latest)/i;
export const LAG_RETRIES = 4;
export const LAG_RETRY_MS = 800;

/** Whether a failure looks like a node that has not caught up (worth asking again), not a refused request. */
export const isTrailingNodeError = (e: unknown): boolean => !isRangeLimitError(e) && TRAILING_NODE.test(errorText(e));

async function getLogsRaw(client: Client, q: LogQuery, fromBlock: bigint, toBlock: bigint): Promise<Log[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await getLogsOnce(client, q, fromBlock, toBlock);
    } catch (e) {
      if (attempt >= LAG_RETRIES || !isTrailingNodeError(e)) throw e;
      await new Promise((r) => setTimeout(r, LAG_RETRY_MS * attempt));
    }
  }
}

async function getLogsOnce(client: Client, q: LogQuery, fromBlock: bigint, toBlock: bigint): Promise<Log[]> {
  const filter: Record<string, unknown> = { fromBlock: numberToHex(fromBlock), toBlock: numberToHex(toBlock) };
  if (q.address) filter.address = q.address;
  if (q.topics) filter.topics = q.topics;
  const logs = (await client.request({ method: 'eth_getLogs', params: [filter as never] })) as RpcLog[] | null;
  if (!Array.isArray(logs)) throw new Error(`eth_getLogs [${fromBlock}, ${toBlock}] returned no list`);
  return logs.map((l) => formatLog(l));
}

const byPosition = (a: Log, b: Log) =>
  a.blockNumber === b.blockNumber ? (a.logIndex ?? 0) - (b.logIndex ?? 0) : a.blockNumber! < b.blockNumber! ? -1 : 1;

/**
 * Every log matching `q` in `[fromBlock, toBlock]`, fetched in windows of at most `maxRange` blocks. When the endpoint
 * refuses a window's range, the window size is halved (for this and every later window) and the refused window is
 * fetched again in pieces, up to `MAX_HALVINGS` times; then `LogRangeError`. Any other failure throws as it is, so a
 * scan never returns with a window missing. Logs come back in chain order.
 */
export async function getLogsChunked(client: Client, q: LogQuery, opts: ChunkOptions): Promise<Log[]> {
  if (opts.maxRange < 1n) throw new RangeError('maxRange must be at least 1');
  if (q.toBlock < q.fromBlock) return [];
  let size = opts.maxRange;
  let halvings = 0;
  let cursor = q.fromBlock;
  const retry: [bigint, bigint][] = [];
  const found: Log[][] = [];

  const next = (): [bigint, bigint] | undefined => {
    const again = retry.shift();
    if (again) {
      // Queued before a later halving: fetch it at the size learned since, not the one it was cut at.
      const [a, b] = again;
      if (b - a + 1n <= size) return again;
      retry.unshift([a + size, b]);
      return [a, a + size - 1n];
    }
    if (cursor > q.toBlock) return undefined;
    const end = cursor + size - 1n < q.toBlock ? cursor + size - 1n : q.toBlock;
    const w: [bigint, bigint] = [cursor, end];
    cursor = end + 1n;
    return w;
  };

  const worker = async () => {
    for (let w = next(); w; w = next()) {
      const [from, to] = w;
      try {
        found.push(await getLogsRaw(client, q, from, to));
      } catch (e) {
        if (!isRangeLimitError(e)) throw e;
        const width = to - from + 1n;
        // Halve only if no other window already brought the size below this one.
        if (width <= size) {
          if (halvings >= MAX_HALVINGS || width === 1n) throw new LogRangeError(from, to, e);
          halvings++;
          size = width / 2n;
        }
        for (let a = from; a <= to; a += size) retry.push([a, a + size - 1n < to ? a + size - 1n : to]);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency ?? 1) }, worker));
  return found.flat().sort(byPosition);
}

/**
 * Scans `[fromBlock, toBlock]` forward one window at a time and stops after the first window in which `done` holds
 * for everything found so far. For "the first log after X" searches that usually end in the first window.
 */
export async function scanForward(
  client: Client,
  q: LogQuery,
  opts: ChunkOptions & { done: (logs: Log[]) => boolean },
): Promise<Log[]> {
  const all: Log[] = [];
  for (let from = q.fromBlock; from <= q.toBlock; from += opts.maxRange) {
    const to = from + opts.maxRange - 1n < q.toBlock ? from + opts.maxRange - 1n : q.toBlock;
    all.push(...(await getLogsChunked(client, { ...q, fromBlock: from, toBlock: to }, { maxRange: opts.maxRange })));
    if (opts.done(all)) break;
  }
  return all;
}

/**
 * Scans `[fromBlock, toBlock]` backward one window at a time, newest first, until `enough` holds for what it found.
 * Returns the logs in chain order.
 */
export async function scanBackward(
  client: Client,
  q: LogQuery,
  opts: ChunkOptions & { enough: (logs: Log[]) => boolean },
): Promise<Log[]> {
  const all: Log[] = [];
  for (let to = q.toBlock; to >= q.fromBlock; to -= opts.maxRange) {
    const from = to - opts.maxRange + 1n > q.fromBlock ? to - opts.maxRange + 1n : q.fromBlock;
    all.unshift(...(await getLogsChunked(client, { ...q, fromBlock: from, toBlock: to }, { maxRange: opts.maxRange })));
    if (opts.enough(all)) break;
  }
  return all;
}
