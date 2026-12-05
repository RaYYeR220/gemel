import { describe, expect, it } from 'vitest';
import { custom, encodeAbiParameters, getAbiItem, hexToNumber, numberToHex, pad, toEventSelector, type Hex } from 'viem';
import {
  RESCAN_SEC,
  blocksIn,
  exportScoreCache,
  gemelClearingAbi,
  gemelHookAbi,
  importScoreCache,
  newScoreCache,
  parseDeployment,
  readScoreboard,
  scoreCursor,
  type ReadContext,
} from '../src/index.ts';
import { createPublicClient } from 'viem';
import { loadFixture, type Net } from './rpcFixture.ts';

const deployment = parseDeployment('main', loadFixture('status').deployment);
const sel = (abi: typeof gemelHookAbi | typeof gemelClearingAbi, name: string): Hex => toEventSelector(getAbiItem({ abi, name } as never) as never);
const topicOf = (n: bigint | number): Hex => pad(numberToHex(BigInt(n)), { size: 32 });
const deployOf = (net: Net): number => Number(net === 'lasna' ? deployment.lasna.deployBlock : deployment.chains[net].deployBlock);

type Ev = { block: number; topics: Hex[]; data?: Hex; tx?: number };
interface Chain {
  events: Ev[];
  head: number;
  /** Every eth_getLogs asked, as [from, to]. */
  asked: [number, number][];
}

/** A synthetic chain per net: logs by block, a movable head, and a record of every getLogs window asked. */
function world() {
  const chains: Record<Net, Chain> = {
    base: { events: [], head: deployOf('base') + 50, asked: [] },
    unichain: { events: [], head: deployOf('unichain') + 50, asked: [] },
    lasna: { events: [], head: deployOf('lasna') + 50, asked: [] },
  };
  const transport = (net: Net) =>
    custom(
      {
        async request({ method, params }: { method: string; params?: [{ fromBlock: Hex; toBlock: Hex }] }) {
          const c = chains[net];
          if (method === 'eth_blockNumber') return numberToHex(c.head);
          if (method !== 'eth_getLogs') throw new Error(`unexpected ${method}`);
          const from = hexToNumber(params![0].fromBlock);
          const to = hexToNumber(params![0].toBlock);
          c.asked.push([from, to]);
          return c.events
            .filter((e) => e.block >= from && e.block <= to)
            .map((e, i) => ({
              address: net === 'lasna' ? deployment.lasna.rc : deployment.chains[net].hook,
              topics: e.topics,
              data: e.data ?? '0x',
              blockNumber: numberToHex(e.block),
              blockHash: `0x${'22'.repeat(32)}`,
              transactionHash: pad(numberToHex(e.tx ?? e.block), { size: 32 }),
              transactionIndex: '0x0',
              logIndex: numberToHex(i),
              removed: false,
            }));
        },
      },
      { retryCount: 0 },
    );
  const client = (net: Net) => createPublicClient({ transport: transport(net) }) as never;
  const ctx: ReadContext = {
    deployment,
    clients: { base: client('base'), unichain: client('unichain'), lasna: client('lasna') },
    logRange: { base: 1000n, unichain: 1000n, lasna: 1000n },
    concurrency: 1,
  };
  return { chains, ctx };
}

const reclaimed = (block: number, id: number): Ev => ({ block, topics: [sel(gemelHookAbi, 'OrderReclaimed'), topicOf(id)] });
const applied = (block: number, settleId: number, filled: number, tx = block): Ev => ({
  block,
  tx,
  topics: [sel(gemelHookAbi, 'SettlementApplied'), topicOf(settleId)],
  data: encodeAbiParameters([{ type: 'uint8' }, { type: 'uint8' }, { type: 'uint8' }], [filled, 0, 0]),
});
const stuck = (block: number, id: number): Ev => ({ block, topics: [sel(gemelClearingAbi, 'OrderStuck'), topicOf(0), topicOf(id)] });

describe('scoreboard snapshot', () => {
  it('snapshot_roundTripsThroughJson_andResumesForwardOnly', async () => {
    const { chains, ctx } = world();
    const b0 = deployOf('base');
    chains.base.events.push(reclaimed(b0 + 10, 1), applied(b0 + 20, 7, 2));
    chains.lasna.events.push(stuck(deployOf('lasna') + 5, 9));
    const cache = newScoreCache(ctx);
    expect(await readScoreboard(ctx, cache)).toMatchObject({ reclaimed: 1, filled: 2, stuckOrders: 1 });

    // Persisted as JSON (as sync-data writes it) and read back: the same counts and cursor.
    const snap = JSON.parse(JSON.stringify(exportScoreCache(ctx, cache)));
    const resumed = importScoreCache(ctx, snap)!;
    expect(scoreCursor(resumed)).toEqual(scoreCursor(cache));

    // The chain moves on; a resumed count scans only from the snapshot's tail, never from the deploy blocks.
    chains.base.head += 2000;
    chains.unichain.head += 2000;
    chains.lasna.head += 2000;
    chains.base.events.push(reclaimed(b0 + 1500, 2), applied(b0 + 1600, 8, 1));
    for (const c of Object.values(chains)) c.asked.length = 0;
    const board = await readScoreboard(ctx, resumed);
    for (const net of ['base', 'unichain', 'lasna'] as const) {
      const floor = Number(scoreCursor(cache)[net] - blocksIn(net, RESCAN_SEC) + 1n);
      expect(Math.min(...chains[net].asked.map(([f]) => f)), net).toBeGreaterThanOrEqual(Math.max(floor, deployOf(net)));
    }
    expect(chains.base.asked.every(([f]) => f > b0 + 20 - Number(blocksIn('base', RESCAN_SEC)))).toBe(true);

    // Same answer as counting everything from deployment.
    const full = await readScoreboard(ctx, newScoreCache(ctx));
    expect(board).toEqual(full);
    expect(board).toMatchObject({ reclaimed: 2, filled: 3, stuckOrders: 1 });
  });

  it('snapshot_resendAfterSnapshot_countedOnce', async () => {
    const { chains, ctx } = world();
    const b0 = deployOf('base');
    chains.base.events.push(applied(b0 + 5, 3, 1, 111));
    const cache = newScoreCache(ctx);
    await readScoreboard(ctx, cache);
    const resumed = importScoreCache(ctx, JSON.parse(JSON.stringify(exportScoreCache(ctx, cache))))!;
    // A resend of settlement 3 lands well after the snapshot, in another transaction: still one settlement.
    chains.base.head += 5000;
    chains.base.events.push(applied(b0 + 4000, 3, 1, 222));
    expect((await readScoreboard(ctx, resumed)).filled).toBe(1);
  });

  it('snapshot_ofOtherContracts_isNotResumed', () => {
    const { ctx } = world();
    const snap = exportScoreCache(ctx, newScoreCache(ctx));
    expect(importScoreCache(ctx, snap)).toBeDefined();
    expect(importScoreCache(ctx, { ...snap, contracts: { ...snap.contracts, rc: '0x0000000000000000000000000000000000000001' } })).toBeUndefined();
    expect(importScoreCache(ctx, { schema: 'something-else' })).toBeUndefined();
    expect(importScoreCache(ctx, undefined)).toBeUndefined();
  });

  it('scoreboard_maxBlocks_boundsEachCall_andCatchesUp', async () => {
    const { chains, ctx } = world();
    const b0 = deployOf('base');
    chains.base.head = b0 + 10_000;
    chains.base.events.push(reclaimed(b0 + 100, 1), reclaimed(b0 + 4_500, 2), reclaimed(b0 + 9_900, 3));
    const cache = newScoreCache(ctx);
    const maxBlocks = { base: 3_000n, unichain: 3_000n, lasna: 3_000n };

    const first = await readScoreboard(ctx, cache, { maxBlocks });
    // Counted up to the bound only: one reclaim so far, and nothing past deploy-1 + 3000 was asked.
    expect(first.reclaimed).toBe(1);
    expect(scoreCursor(cache).base).toBe(BigInt(b0 - 1 + 3_000));
    expect(Math.max(...chains.base.asked.map(([, t]) => t))).toBeLessThanOrEqual(b0 - 1 + 3_000);

    let calls = 1;
    while (scoreCursor(cache).base < BigInt(chains.base.head)) {
      const before = scoreCursor(cache).base;
      chains.base.asked.length = 0;
      await readScoreboard(ctx, cache, { maxBlocks });
      expect(Math.max(...chains.base.asked.map(([, t]) => t))).toBeLessThanOrEqual(Number(before + 3_000n));
      calls++;
    }
    expect(calls).toBe(4);
    expect((await readScoreboard(ctx, cache, { maxBlocks })).reclaimed).toBe(3);
    expect(await readScoreboard(ctx, newScoreCache(ctx))).toMatchObject({ reclaimed: 3 });
  });
});
