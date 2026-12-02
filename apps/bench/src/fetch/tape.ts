import type { ChainKey, Source, TapeFile, TapeSourceKey, TapeTrade } from '@gemel/sdk';
import { blockAtTs, makeBlockTs, type Anchor } from './blockTs.ts';
import { V3_SWAP_TOPIC, V4_SWAP_TOPIC, decodeV3Swap, decodeV4Swap, hexToNum, type DecodeCtx, type RawLog } from './decode.ts';
import { getLogsChunked, rpcCall } from './rpc.ts';

const RPC = {
  base: process.env.GEMEL_RPC_BASE_MAINNET ?? 'https://base-rpc.publicnode.com',
  unichain: process.env.GEMEL_RPC_UNICHAIN_MAINNET ?? 'https://mainnet.unichain.org',
};
// Measured 2026-12-02: Base mainnet blocks are 200 ms, Unichain mainnet 1 s.
/** Provenance form of an RPC URL: origin only, so keys in userinfo, path or query are never recorded. */
export function rpcOrigin(url: string): string {
  return new URL(url).origin;
}

const BLOCK_TIME_MS: Record<ChainKey, number> = { base: 200, unichain: 1000 };
const CUSTOM = {
  base: !!process.env.GEMEL_RPC_BASE_MAINNET,
  unichain: !!process.env.GEMEL_RPC_UNICHAIN_MAINNET,
};
const LOG_CAP = 1000;

interface Spec {
  key: TapeSourceKey;
  chain: ChainKey;
  version: 3 | 4;
  address: string;
  poolId?: string;
}

const SPECS: Spec[] = [
  { key: 'base-v3-500', chain: 'base', version: 3, address: '0xd0b53d9277642d899df5c87a3966a349a798f224' },
  {
    key: 'base-v4-500', chain: 'base', version: 4,
    address: '0x498581fF718922c3f8e6A244956aF099B2652b2b',
    poolId: '0x96d4b53a38337a5733179751781178a2613306063c511b78cd02684739288c0a',
  },
  {
    key: 'uni-v4-500', chain: 'unichain', version: 4,
    address: '0x1F98400000000000000000000000000000000004',
    poolId: '0x3258f413c7a88cda2fa8709a589d221a80f6574f63df5a5b6774485d8acc39d9',
  },
];

/** Window end: WINDOW_END (ISO) or the last full UTC hour. */
export function windowEndSec(env = process.env.WINDOW_END, nowMs = Date.now()): number {
  if (env) return Math.floor(Date.parse(env) / 1000);
  return Math.floor(nowMs / 3_600_000) * 3600;
}

export function windowTag(endSec: number): string {
  return new Date(endSec * 1000).toISOString().replace(/[-:]/g, '').slice(0, 11) + 'Z';
}

interface ChainBlocks { from: number; to: number; tsMsOf: (b: number) => number }

async function blockTsMs(chain: ChainKey, n: number): Promise<number> {
  const b = await rpcCall<{ timestamp: string; timestampMs?: string }>(RPC[chain], 'eth_getBlockByNumber', ['0x' + n.toString(16), false]);
  return b.timestampMs ? hexToNum(b.timestampMs) : hexToNum(b.timestamp) * 1000;
}

/** First block with time >= targetMs, walking from an estimate (the chain is linear, so this converges in a step or two). */
async function firstBlockAtOrAfter(chain: ChainKey, head: Anchor, targetMs: number): Promise<Anchor> {
  const bt = BLOCK_TIME_MS[chain];
  let n = blockAtTs(head, targetMs, bt);
  for (let i = 0; i < 20; i++) {
    const tsMs = await blockTsMs(chain, n);
    if (tsMs >= targetMs && (await blockTsMs(chain, n - 1)) < targetMs) return { block: n, tsMs };
    n += tsMs >= targetMs ? -Math.max(1, Math.floor((tsMs - targetMs) / bt)) : Math.max(1, Math.ceil((targetMs - tsMs) / bt));
  }
  throw new Error(`${chain}: could not locate block at ${targetMs}`);
}

/** Blocks covering [fromSec, toSec), with the fixed-block-time assumption checked between the two boundary blocks. */
async function locate(chain: ChainKey, fromSec: number, toSec: number): Promise<ChainBlocks> {
  const headN = hexToNum(await rpcCall<string>(RPC[chain], 'eth_blockNumber', []));
  const head: Anchor = { block: headN, tsMs: await blockTsMs(chain, headN) };
  if (head.tsMs < toSec * 1000) throw new Error(`${chain}: window end is in the future of the chain head`);
  const a = await firstBlockAtOrAfter(chain, head, fromSec * 1000);
  const b = await firstBlockAtOrAfter(chain, head, toSec * 1000);
  const tsMsOf = makeBlockTs(a, b, BLOCK_TIME_MS[chain]);
  return { from: a.block, to: b.block - 1, tsMsOf };
}

export async function fetchTape(fromSec: number, toSec: number): Promise<TapeFile> {
  const located: Partial<Record<ChainKey, ChainBlocks>> = {};
  for (const c of ['base', 'unichain'] as ChainKey[]) located[c] = await locate(c, fromSec, toSec);

  const trades: TapeTrade[] = [];
  const sources: Source[] = [];
  for (const spec of SPECS) {
    const blocks = located[spec.chain]!;
    const topics = spec.version === 3 ? [V3_SWAP_TOPIC] : [V4_SWAP_TOPIC, spec.poolId!];
    const logs: RawLog[] = await getLogsChunked(
      RPC[spec.chain], { address: spec.address, topics }, blocks.from, blocks.to, LOG_CAP,
    );
    const ctx: DecodeCtx = { chain: spec.chain, source: spec.key, tsOf: (b) => Math.floor(blocks.tsMsOf(b) / 1000) };
    const decode = spec.version === 3 ? decodeV3Swap : decodeV4Swap;
    const decoded = logs.map((l) => decode(l, ctx));
    for (const t of decoded) {
      if (t.ts < fromSec || t.ts >= toSec) throw new Error(`${spec.key}: trade ts ${t.ts} outside window`);
      // cross-check a log-reported timestamp against the linear block map
      if (t.ts !== Math.floor(blocks.tsMsOf(t.block) / 1000)) throw new Error(`${spec.key}: block ${t.block} timestamp breaks linearity`);
    }
    trades.push(...decoded);
    sources.push({
      key: spec.key, chain: spec.chain, rpc: rpcOrigin(RPC[spec.chain]), ...(CUSTOM[spec.chain] ? { custom: true } : {}), address: spec.address,
      ...(spec.poolId ? { poolId: spec.poolId } : {}),
      fromBlock: blocks.from, toBlock: blocks.to, count: decoded.length,
    });
    console.log(`${spec.key}: ${decoded.length} swaps, blocks ${blocks.from}..${blocks.to}`);
  }
  trades.sort((x, y) => x.ts - y.ts || x.chain.localeCompare(y.chain) || x.block - y.block || x.logIndex - y.logIndex);
  return { schema: 'gemel.tape/1', window: { fromSec, toSec }, sources, trades };
}
