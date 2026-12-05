import { describe, expect, it } from 'vitest';
import { createPublicClient, custom, numberToHex, type Hex } from 'viem';
import { getLogsChunked, isRangeLimitError, isRateLimitError, readTransport, type ReadEndpoint } from '../src/index.ts';

type Answer = (method: string, params: unknown[]) => unknown;

/** A scripted endpoint: records what it was asked; `answer` returns a result or throws. */
function endpoint(url: string, logRange: number, answer: Answer, extra: Partial<ReadEndpoint> = {}) {
  const asked: { method: string; params: unknown[] }[] = [];
  const e: ReadEndpoint = {
    url,
    logRange,
    ...extra,
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown[] }) {
          asked.push({ method, params: params ?? [] });
          return answer(method, params ?? []);
        },
      },
      { retryCount: 0 },
    ),
  };
  return { e, asked };
}

const rateLimited = () => {
  throw Object.assign(new Error('Your IP has exceeded its request rate limit.'), { code: -32016 });
};
const logsQuery = (from: number, to: number) => ({ fromBlock: numberToHex(from), toBlock: numberToHex(to) });
const HEAD = 1_000_000;
const ok: Answer = (method) => (method === 'eth_blockNumber' ? numberToHex(HEAD) : method === 'eth_getLogs' ? [] : null);

function clientOf(endpoints: ReadEndpoint[], clock = { t: 0 }) {
  const slept: number[] = [];
  const transport = readTransport(endpoints, {
    now: () => clock.t,
    sleep: async (ms) => {
      slept.push(ms);
      clock.t += ms;
    },
    retryDelayMs: 1,
    retryCount: 2,
  });
  const client = createPublicClient({ transport });
  const request = (method: string, params: unknown[] = []) => client.request({ method, params } as never) as Promise<unknown>;
  return { client, request, slept, clock };
}

describe('read transport', () => {
  it('readTransport_logSpanGoesOnlyToEndpointsWhoseCapCoversIt', async () => {
    const wide = endpoint('https://wide.example', 50_000, ok);
    const narrow = endpoint('https://narrow.example', 1_000, ok);
    const { request } = clientOf([narrow.e, wide.e]);
    await request('eth_getLogs', [logsQuery(1, 20_000)]);
    expect(wide.asked.map((a) => a.method)).toEqual(['eth_getLogs']);
    expect(narrow.asked).toHaveLength(0);
    // A span both take goes to the first in order.
    await request('eth_getLogs', [logsQuery(1, 500)]);
    expect(narrow.asked).toHaveLength(1);
  });

  it('readTransport_spanNoEndpointTakes_isARangeError_soTheChunkerHalves', async () => {
    const narrow = endpoint('https://narrow.example', 1_000, ok);
    const { request, client } = clientOf([narrow.e]);
    const err = await request('eth_getLogs', [logsQuery(1, 4_000)]).catch((e) => e);
    expect(isRangeLimitError(err)).toBe(true);
    expect(narrow.asked).toHaveLength(0);
    // The chunker halves until the endpoint's cap is reached, and the scan completes.
    const logs = await getLogsChunked(client, { fromBlock: 1n, toBlock: 4_000n }, { maxRange: 4_000n });
    expect(logs).toEqual([]);
    expect(narrow.asked.every((a) => {
      const q = a.params[0] as { fromBlock: Hex; toBlock: Hex };
      return BigInt(q.toBlock) - BigInt(q.fromBlock) + 1n <= 1_000n;
    })).toBe(true);
  });

  it('readTransport_rateLimited_fallsBack_thenAsksItLastWhileCooling', async () => {
    let throttled = true;
    const a = endpoint('https://a.example', 1_000, (m, p) => (throttled ? rateLimited() : ok(m, p)));
    const b = endpoint('https://b.example', 1_000, ok);
    const { request, clock } = clientOf([a.e, b.e]);
    expect(await request('eth_blockNumber')).toBe(numberToHex(HEAD));
    expect(a.asked).toHaveLength(1);
    expect(b.asked).toHaveLength(1);
    // While a cools down, b is asked first and a is not asked at all.
    await request('eth_blockNumber');
    expect(a.asked).toHaveLength(1);
    expect(b.asked).toHaveLength(2);
    // Once its cooldown has passed, a is first again.
    throttled = false;
    clock.t += 60_000;
    await request('eth_blockNumber');
    expect(a.asked).toHaveLength(2);
    expect(b.asked).toHaveLength(2);
  });

  it('readTransport_throttled_backsOff_andWaitsOutTheCooldown', async () => {
    let left = 3;
    const a = endpoint('https://a.example', 1_000, (m, p) => (left-- > 0 ? rateLimited() : ok(m, p)));
    const { request, slept } = clientOf([a.e]);
    // Throttled on the first ask and on both retry rounds: the request fails as a rate limit.
    const err = await request('eth_blockNumber').catch((e) => e);
    expect(isRateLimitError(err)).toBe(true);
    expect(a.asked).toHaveLength(3);
    // The next request finds every endpoint cooling: it waits for the cooldown to pass, then asks.
    expect(await request('eth_blockNumber')).toBe(numberToHex(HEAD));
    expect(slept.length).toBe(1);
    expect(slept[0]).toBeGreaterThan(0);
    expect(isRateLimitError(Object.assign(new Error('x'), { status: 429 }))).toBe(true);
    expect(isRateLimitError(new Error('execution reverted'))).toBe(false);
  });

  it('readTransport_prunedEndpoint_onlyForRecentBlocks_andLastForReceipts', async () => {
    const pruned = endpoint('https://pruned.example', 50_000, ok, { recentBlocks: 1_000 });
    const archive = endpoint('https://archive.example', 1_000, ok);
    const { request } = clientOf([pruned.e, archive.e]);
    await request('eth_blockNumber'); // learns the head through the pruned one (first in order)
    expect(pruned.asked).toHaveLength(1);
    await request('eth_getLogs', [logsQuery(HEAD - 500, HEAD)]);
    expect(pruned.asked).toHaveLength(2);
    // Too old for the pruned node: only the archive one, in windows it accepts.
    await request('eth_getLogs', [logsQuery(HEAD - 5_000, HEAD - 4_500)]);
    expect(pruned.asked).toHaveLength(2);
    expect(archive.asked).toHaveLength(1);
    // A receipt (block unknown): the archive one first, since a pruned node answers an old one with null.
    await request('eth_getTransactionReceipt', [`0x${'11'.repeat(32)}`]);
    expect(archive.asked.at(-1)!.method).toBe('eth_getTransactionReceipt');
    expect(pruned.asked.some((a) => a.method === 'eth_getTransactionReceipt')).toBe(false);
  });

  it('readTransport_skippedMethods_neverAsked', async () => {
    const noMs = endpoint('https://no-ms.example', 50_000, ok, { skip: ['eth_getBlockByNumber'] });
    const other = endpoint('https://other.example', 200, ok);
    const { request } = clientOf([noMs.e, other.e]);
    await request('eth_getBlockByNumber', ['latest', false]);
    expect(noMs.asked).toHaveLength(0);
    expect(other.asked).toHaveLength(1);
  });

  it('readTransport_wideEndpointsDown_halvesToTheNarrowOnes', async () => {
    const wide = endpoint('https://wide.example', 50_000, rateLimited);
    const narrow = endpoint('https://narrow.example', 1_000, ok);
    const { client } = clientOf([wide.e, narrow.e]);
    const logs = await getLogsChunked(client, { fromBlock: 1n, toBlock: 20_000n }, { maxRange: 50_000n });
    expect(logs).toEqual([]);
    expect(narrow.asked.length).toBeGreaterThan(0);
    const covered = narrow.asked.reduce((n, a) => {
      const q = a.params[0] as { fromBlock: Hex; toBlock: Hex };
      return n + Number(BigInt(q.toBlock) - BigInt(q.fromBlock) + 1n);
    }, 0);
    expect(covered).toBe(20_000);
  });
});
