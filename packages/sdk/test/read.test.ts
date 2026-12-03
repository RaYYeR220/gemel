import { describe, expect, it } from 'vitest';
import {
  custom,
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionResult,
  formatTransactionReceipt,
  hexToBigInt,
  hexToNumber,
  numberToHex,
  toEventSelector,
  getAbiItem,
  type Hex,
  type Log,
  type RpcTransactionReceipt,
} from 'viem';
import {
  CHAINS,
  LogRangeError,
  createGemel,
  gemelClearingAbi,
  gemelHookAbi,
  getLogsChunked,
  legsOf,
  newScoreCache,
  parseDeployment,
  settleItemsInReceipt,
  tallyHook,
  type GemelOptions,
  type ReadContext,
} from '../src/index.ts';
import { loadFixture, replayTransports, toJson, type Call, type RpcFixture } from './rpcFixture.ts';

const quiet: GemelOptions['read'] = { sleep: async () => {}, lag: { attempts: 1, delayMs: 0 } };

function replay(f: RpcFixture, calls: Call[] = [], rpc = f.rpc) {
  return createGemel({ deployment: parseDeployment('main', f.deployment), transports: replayTransports(rpc, calls), read: quiet });
}

const recorded = (f: RpcFixture, net: 'base' | 'unichain' | 'lasna', method: string) =>
  Object.entries(f.rpc[net]).filter(([k]) => k.startsWith(`${method} `));

describe('chunked logs', () => {
  type Filter = { fromBlock: Hex; toBlock: Hex };
  /** A log at every 100th block, served by a transport that refuses windows wider than `cap` (if any). */
  function logServer(cap?: number) {
    const windows: [number, number][] = [];
    const refused: [number, number][] = [];
    const transport = custom(
      {
        async request({ method, params }: { method: string; params: [Filter] }) {
          if (method !== 'eth_getLogs') throw new Error(`unexpected ${method}`);
          const from = hexToNumber(params[0].fromBlock);
          const to = hexToNumber(params[0].toBlock);
          if (cap !== undefined && to - from + 1 > cap) {
            refused.push([from, to]);
            throw Object.assign(new Error(`eth_getLogs is limited to a ${cap} range`), { code: -32614 });
          }
          windows.push([from, to]);
          const logs = [];
          for (let b = Math.ceil(from / 100) * 100; b <= to; b += 100) {
            logs.push({
              address: '0x0000000000000000000000000000000000000001',
              topics: [],
              data: '0x',
              blockNumber: numberToHex(b),
              blockHash: `0x${'11'.repeat(32)}`,
              transactionHash: `0x${b.toString(16).padStart(64, '0')}`,
              transactionIndex: '0x0',
              logIndex: '0x0',
              removed: false,
            });
          }
          return logs;
        },
      },
      { retryCount: 0 },
    );
    return { client: createPublicClient({ chain: CHAINS.base, transport }), windows, refused };
  }

  it('getLogsChunked_splitsAndHalvesOnRangeError', async () => {
    const all = Array.from({ length: 46 }, (_, i) => BigInt(i * 100)); // blocks 0, 100, ..., 4500
    const plain = logServer();
    const logs = await getLogsChunked(plain.client, { fromBlock: 0n, toBlock: 4500n }, { maxRange: 2000n });
    expect(plain.windows).toEqual([
      [0, 1999],
      [2000, 3999],
      [4000, 4500],
    ]);
    expect(logs.map((l) => l.blockNumber)).toEqual(all);

    // An endpoint capped at 200 blocks: every log still comes back, through halved windows.
    const capped = logServer(200);
    const halved = await getLogsChunked(capped.client, { fromBlock: 0n, toBlock: 4500n }, { maxRange: 2000n });
    expect(halved.map((l) => l.blockNumber)).toEqual(all);
    expect(capped.refused.length).toBeGreaterThan(0);
    expect(capped.windows.every(([a, b]) => b - a + 1 <= 200)).toBe(true);
    // The windows that succeeded tile the range exactly: nothing skipped, nothing twice.
    const tiles = [...capped.windows].sort((x, y) => x[0] - y[0]);
    expect(tiles[0][0]).toBe(0);
    expect(tiles.at(-1)![1]).toBe(4500);
    for (let i = 1; i < tiles.length; i++) expect(tiles[i][0]).toBe(tiles[i - 1][1] + 1);
    // One refusal per halving (2000 -> 1000 -> 500 -> 250 -> 125); later windows start at the learned size.
    expect(capped.refused.length).toBe(4);

    // Six halvings of 2000 still exceed a 10-block cap: the scan fails rather than return a gap.
    await expect(getLogsChunked(logServer(10).client, { fromBlock: 0n, toBlock: 4500n }, { maxRange: 2000n })).rejects.toThrow(LogRangeError);
    // Any other failure is passed on as it is.
    const broken = createPublicClient({
      chain: CHAINS.base,
      transport: custom({ request: async () => { throw new Error('upstream unavailable'); } }, { retryCount: 0 }),
    });
    await expect(getLogsChunked(broken, { fromBlock: 0n, toBlock: 10n }, { maxRange: 2000n })).rejects.toThrow(/upstream unavailable/);
  });
});

describe('block time', () => {
  const oneBlock = (block: Record<string, Hex>) =>
    createGemel({
      deployment: parseDeployment('main', loadFixture('status').deployment),
      transports: {
        base: custom({ request: async () => block }, { retryCount: 0 }),
        unichain: custom({ request: async () => block }, { retryCount: 0 }),
      },
      read: quiet,
    });

  it('blockTimeMs_baseUsesTimestampMs', async () => {
    const t = await oneBlock({ number: '0x1', timestamp: '0x698ba0c0', timestampMs: '0x19c4ab8c0c8' }).blockTimeMs('base', 1n);
    expect(t).toEqual({ tsMs: 0x19c4ab8c0c8, resolutionMs: 200 });
    // A captured Base block: its own millisecond field, not seconds × 1000.
    const f = loadFixture('order-base-5');
    const [key, raw] = recorded(f, 'base', 'eth_getBlockByNumber')[0] as [string, { timestamp: Hex; timestampMs: Hex }];
    const n = hexToBigInt(JSON.parse(key.slice('eth_getBlockByNumber '.length))[0]);
    const live = await replay(f).blockTimeMs('base', n);
    expect(live).toEqual({ tsMs: hexToNumber(raw.timestampMs), resolutionMs: 200 });
  });

  it('blockTimeMs_unichainSeconds', async () => {
    const t = await oneBlock({ number: '0x1', timestamp: '0x6a000000' }).blockTimeMs('unichain', 1n);
    expect(t).toEqual({ tsMs: 0x6a000000 * 1000, resolutionMs: 1000 });
    const f = loadFixture('order-unichain-5');
    const [key, raw] = recorded(f, 'unichain', 'eth_getBlockByNumber')[0] as [string, { timestamp: Hex; timestampMs?: Hex }];
    expect(raw.timestampMs).toBeUndefined();
    const n = hexToBigInt(JSON.parse(key.slice('eth_getBlockByNumber '.length))[0]);
    expect(await replay(f).blockTimeMs('unichain', n)).toEqual({ tsMs: hexToNumber(raw.timestamp) * 1000, resolutionMs: 1000 });
    // A Base block without milliseconds is refused rather than read at a coarser resolution.
    await expect(oneBlock({ number: '0x1', timestamp: '0x6a000000' }).blockTimeMs('base', 1n)).rejects.toThrow(/timestampMs/);
  });
});

describe('order joiner', () => {
  it('traceOrder_filled_joinsAllLegs', async () => {
    const f = loadFixture('order-base-5');
    const t = await replay(f).traceOrder('base', 5n);
    expect(t.outcome).toBe('filled');
    expect(t.seen?.lasnaBlock).toBe(9834223n);
    expect(t.batch?.batchId).toBe(8n);
    expect(t.settle?.tx).toBe('0xe44c6b49386ea4d8c07ed0d677777ffb0db5c10e23d265761c2950b275103399');
    expect(t.settle?.settleId).toBe(9n);
    expect(t.originTx).toBe('0xf3913426b7c07fc20c322df7c16a262690eb5e7aadf5d8f19c621c9a8b2737e4');
    expect(t.amountOut).toBe(50_283_800_745_504n);
    expect(t.skips).toBe(0);
    expect(t.resolutionMs).toBe(200);
    expect(t.latencyMs).toBe(t.settle!.tsMs - t.originTsMs);
    expect(t.latencyMs).toBeGreaterThan(0);
    expect(t.refundLatencyMs).toBeUndefined();
    // Every leg in order: origin block < settle block, OrderSeen before the clearing on Lasna.
    expect(t.settle!.block > t.originBlock).toBe(true);
    expect(t.batch!.lasnaBlock > t.seen!.lasnaBlock).toBe(true);
    expect(toJson(t)).toEqual(f.expected);

    // The same order from its origin transaction.
    const byTx = await replay(f).latencyOf('base', t.originTx);
    expect(toJson(byTx)).toEqual(f.expected);
  });

  it('legsOf_breaksTheLoopDown', async () => {
    const t = await replay(loadFixture('order-base-5')).traceOrder('base', 5n);
    expect(legsOf(t)).toEqual({
      chain: 'base',
      orderId: 5n,
      origin: { block: 66_787_747n, tx: t.originTx, tsMs: t.originTsMs },
      seen: { lasnaBlock: 9_834_223n, lasnaTx: t.seen!.lasnaTx },
      cleared: { lasnaBlock: 9_834_224n, lasnaTx: t.batch!.lasnaTx, batchId: 8n, lasnaBlocksAfterSeen: 1 },
      settled: { block: 66_787_758n, tx: t.settle!.tx, tsMs: t.settle!.tsMs, blocksAfterOrigin: 11, msAfterOrigin: 2200 },
      totalMs: 2200,
      resolutionMs: 200,
    });
  });

  it('traceOrder_everyCapturedOrder', async () => {
    for (const name of ['order-base-2', 'order-base-3', 'order-base-4', 'order-unichain-2', 'order-unichain-3', 'order-unichain-4', 'order-unichain-5']) {
      const f = loadFixture(name);
      const t = await replay(f).traceOrder(f.subject.chain as 'base', BigInt(f.subject.orderId));
      expect(toJson(t), name).toEqual(f.expected);
      expect(t.latencyMs, name).toBe(t.settle!.tsMs - t.originTsMs);
      expect(t.resolutionMs, name).toBe(f.subject.chain === 'base' ? 200 : 1000);
      // Unichain blocks carry whole seconds only.
      if (f.subject.chain === 'unichain') expect(t.latencyMs! % 1000, name).toBe(0);
    }
  });

  it('traceOrder_resettled_usesFinalSettleId', async () => {
    const f = loadFixture('order-base-5-resettled');
    expect(f.synthetic?.from).toBe('order-base-5');
    const n = BigInt(f.subject.refusedSettleId);
    const t = await replay(f).traceOrder('base', 5n);
    expect(t.outcome).toBe('filled');
    expect(t.settle?.settleId).toBe(n + 1n);
    expect(t.skips).toBe(1);
    // Measured to the settlement that paid it, never to the refused attempt.
    expect(t.settle?.tx).not.toBe(f.subject.refusedTx);
    expect(t.settle?.tx).toBe('0xe44c6b49386ea4d8c07ed0d677777ffb0db5c10e23d265761c2950b275103399');
    expect(t.latencyMs).toBe(t.settle!.tsMs - t.originTsMs);
    expect(t.latencyMs).toBe(2200);
    expect(t.batch?.batchId).toBe(8n);
  });

  it('traceOrder_refunded', async () => {
    const f = loadFixture('order-unichain-5-refunded');
    expect(f.synthetic?.from).toBe('order-unichain-5');
    const t = await replay(f).traceOrder('unichain', 5n);
    expect(t.outcome).toBe('refunded');
    expect(t.amountOut).toBe(0n);
    expect(t.latencyMs).toBeUndefined();
    expect(t.refundLatencyMs).toBe(t.settle!.tsMs - t.originTsMs);
    expect(t.refundLatencyMs).toBe(4000);
  });

  it('latency_neverUsesLasnaTimestamp', async () => {
    const f = loadFixture('order-base-5');
    const calls: Call[] = [];
    const t = await replay(f, calls).traceOrder('base', 5n);
    expect(calls.filter((c) => c.net === 'lasna' && c.method === 'eth_getBlockByNumber')).toEqual([]);
    // Every Lasna time the recorded answers carry, moved by a day: nothing in the trace changes.
    const rpc = structuredClone(f.rpc);
    const shift = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(shift);
      if (v && typeof v === 'object') {
        return Object.fromEntries(
          Object.entries(v).map(([k, x]) => [k, /timestamp/i.test(k) && typeof x === 'string' ? numberToHex(hexToBigInt(x as Hex) + 86_400n) : shift(x)]),
        );
      }
      return v;
    };
    for (const k of Object.keys(rpc.lasna)) rpc.lasna[k] = shift(rpc.lasna[k]);
    expect(JSON.stringify(rpc.lasna)).not.toBe(JSON.stringify(f.rpc.lasna));
    const moved = await replay(f, [], rpc).traceOrder('base', 5n);
    expect(moved.latencyMs).toBe(t.latencyMs);
    expect(toJson(moved)).toEqual(toJson(t));
  });

  it('batch_crossChainFlag', async () => {
    const b = await replay(loadFixture('order-base-2')).traceOrder('base', 2n);
    const u = await replay(loadFixture('order-unichain-2')).traceOrder('unichain', 2n);
    expect(b.batch?.crossChain).toBe(true);
    expect(u.batch?.crossChain).toBe(true);
    expect(b.batch?.batchId).toBe(u.batch?.batchId);
    expect(b.batch?.priceX96).toBe(u.batch?.priceX96);
    expect(b.batch?.lasnaTx).toBe(u.batch?.lasnaTx);
    // Each paid on its own chain, under its own settlement.
    expect(b.settle?.settleId).not.toBe(u.settle?.settleId);
    // A batch with one chain's orders only is not cross-chain.
    expect((await replay(loadFixture('order-base-3')).traceOrder('base', 3n)).batch?.crossChain).toBe(false);
  });

  it('settleItems_decodedFromClearingReceipt', () => {
    const f = loadFixture('order-base-2');
    const [, raw] = recorded(f, 'lasna', 'eth_getTransactionReceipt')[0] as [string, RpcTransactionReceipt];
    const items = settleItemsInReceipt(formatTransactionReceipt(raw));
    expect(items).toEqual(
      new Map([
        [3n, [{ orderId: 2n, amountOut: 523_481_817_643_641n, refund: false }]],
        [4n, [{ orderId: 2n, amountOut: 1_146_171n, refund: false }]],
      ]),
    );
  });

  it('watchFill_waitsThenTraces', async () => {
    const f = loadFixture('order-base-5');
    // The hook answers Pending twice before the fill shows.
    let asked = 0;
    const inner = replayTransports(f.rpc);
    const ordersSel = '0xa469dffa';
    const hook = custom(
      {
        async request(args: { method: string; params?: unknown }) {
          const r = await inner.base({ retryCount: 0 } as never).request(args as never);
          const p = args.params as [{ data?: Hex }] | undefined;
          if (args.method === 'eth_call' && p?.[0]?.data?.startsWith(ordersSel) && asked++ < 2) {
            const o = decodeFunctionResult({ abi: gemelHookAbi, functionName: 'orders', data: r as Hex });
            return encodeFunctionResult({ abi: gemelHookAbi, functionName: 'orders', result: { ...o, status: 1 } });
          }
          return r;
        },
      },
      { retryCount: 0 },
    );
    let clock = 1_000;
    const sleeps: number[] = [];
    const g = createGemel({
      deployment: parseDeployment('main', f.deployment),
      transports: { ...inner, base: hook },
      read: { ...quiet, sleep: async (ms) => void sleeps.push(ms) },
      now: () => (clock += 100),
    });
    const t = await g.watchFill('base', 5n, { pollMs: 250 });
    expect(t.outcome).toBe('filled');
    expect(t.observedAtMs).toBeGreaterThan(1_000);
    expect(sleeps).toEqual([250, 250]);
    expect(toJson({ ...t, observedAtMs: undefined })).toEqual(f.expected);
  });
});

describe('pool status and counts', () => {
  it('status_reportsRcBalanceAndDebt', async () => {
    const f = loadFixture('status');
    const s = await replay(f).status();
    const [, balance] = recorded(f, 'lasna', 'eth_getBalance')[0] as [string, Hex];
    expect(s.rc.balance).toBe(hexToBigInt(balance));
    expect(s.rc.balance).toBe(3_254_225_600_000_000_000n);
    expect(s.rc.debt).toBe(0n);
    expect(s.rc.batchBlocks).toBe(1);
    expect(s.reserves.base > 0n && s.reserves.quote > 0n).toBe(true);
    expect(s.chains.base.lastBatchId > 0n && s.chains.unichain.lastBatchId > 0n).toBe(true);
    // Both hooks show the newest batch each settled; the newest overall is the clearing contract's.
    expect(s.rc.batchId).toBe(9n);
    expect(s.chains.unichain.lastBatchId).toBe(9n);
    expect(s.chains.base.lastBatchId).toBe(8n);
    expect(toJson(s)).toEqual(f.expected);
  });

  it('scoreboard_countsByEvent', async () => {
    const f = loadFixture('scoreboard');
    // Tallied by hand from the captured logs: orders 1-5 on each chain, each filled by its own settlement (Base
    // settles 1, 3, 5, 7, 9; Unichain 2, 4, 6, 8, 10), nine batches (the first pair cleared together in batch 3).
    const hand = { OrderPlaced: 10, SettlementApplied: 10, FillSkipped: 0, OrderReclaimed: 0, OrderStuck: 0, CallbackStuck: 0, ClearFailed: 0, BatchCleared: 9 };
    const sel = (abi: typeof gemelHookAbi | typeof gemelClearingAbi, name: string) => toEventSelector(getAbiItem({ abi, name } as never) as never);
    const logs = (['base', 'unichain', 'lasna'] as const).flatMap((net) =>
      recorded(f, net, 'eth_getLogs').flatMap(([, v]) => v as { topics: Hex[] }[]),
    );
    const count = (abi: typeof gemelHookAbi | typeof gemelClearingAbi, name: string) => logs.filter((l) => l.topics[0] === sel(abi, name)).length;
    for (const name of ['OrderPlaced', 'SettlementApplied', 'FillSkipped', 'OrderReclaimed'] as const) expect(count(gemelHookAbi, name), name).toBe(hand[name]);
    for (const name of ['OrderStuck', 'CallbackStuck', 'ClearFailed', 'BatchCleared'] as const) expect(count(gemelClearingAbi, name), name).toBe(hand[name]);

    const s = await replay(f).scoreboard();
    expect(s).toEqual({ orders: 10, filled: 10, refunded: 0, reclaimed: 0, skipped: 0, stuckOrders: 0, stuckCallbacks: 0, clearFailed: 0, batches: 9 });
  });

  it('scoreboard_countsResentSettlementOnce', () => {
    const f = loadFixture('scoreboard');
    const applied = recorded(f, 'base', 'eth_getLogs')
      .flatMap(([, v]) => v as Log[])
      .filter((l) => l.topics[0] === toEventSelector(getAbiItem({ abi: gemelHookAbi, name: 'SettlementApplied' })));
    expect(applied.length).toBe(5);
    // A resend repeats the acknowledgement word for word; it must count once.
    const t = newScoreCache({ deployment: parseDeployment('main', f.deployment) } as ReadContext).hooks.base;
    tallyHook(t, [...applied, applied[0]]);
    expect(t.filled).toBe(5);
    expect(t.settles.size).toBe(5);
  });
});

describe('inventory moves', () => {
  it('inventoryMoves_joinsLegsById', async () => {
    const f = loadFixture('moves');
    const moves = await replay(f).inventoryMoves(10);
    expect(moves.map((m) => [m.asset, m.id, m.fromChain, m.toChain, m.status])).toEqual([
      ['gETH', 4n, 'base', 'unichain', 'in'],
      ['gETH', 3n, 'unichain', 'base', 'in'],
      ['USDC', 2n, 'base', 'unichain', 'in'],
      ['gETH', 1n, 'base', 'unichain', 'in'],
    ]);
    for (const m of moves) expect(m.latencyMs).toBe(m.inTsMs! - m.outTsMs!);
    // The USDC move's landing is the absorb under the same id: CCTP burn on Base, absorb on Unichain.
    expect(moves[2].outTx).toBe('0xffa8a445d31a1e0deab31bcb60e7dccfd79bcb34bc452ac0b67ad35610b2be0e');
    expect(moves[2].inTx).toBe('0x4a47307d7a355420bee22f81d72031f50fa93d421b206fc57c0c977bd87a97ee');
    expect(toJson(moves)).toEqual(f.expected);
  });
});
