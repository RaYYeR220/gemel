import { custom } from 'viem';
import { describe, expect, it } from 'vitest';
import { createPublicClient } from 'viem';
import { getLogsChunked, isTrailingNodeError } from '../src/read/logs.ts';

describe('getLogsChunked on a trailing node', () => {
  it('getLogs_retriesInvalidParamsFromTrailingNode', async () => {
    let calls = 0;
    const client = createPublicClient({
      transport: custom({
        async request() {
          if (++calls <= 2) throw Object.assign(new Error('Invalid parameters were provided to the RPC method'), { code: -32602 });
          return [];
        },
      }, { retryCount: 0 }),
    });
    const logs = await getLogsChunked(client, { fromBlock: 1n, toBlock: 10n }, { maxRange: 100n });
    expect(logs).toEqual([]);
    expect(calls).toBe(3);
  });

  it('isTrailingNodeError_ignoresRangeAndRateLimits', () => {
    expect(isTrailingNodeError(new Error('Invalid parameters were provided to the RPC method'))).toBe(true);
    expect(isTrailingNodeError(new Error('block range greater than 1000 max'))).toBe(false);
    expect(isTrailingNodeError(new Error('rate limit exceeded'))).toBe(false);
  });
});
