import { hexToNumber, type Log } from 'viem';
import { gemelClearingAbi, gemelHookAbi } from '../abi/index.ts';
import type { ChainKey } from '../results.ts';
import {
  CHAIN_KEYS,
  chainOfIndex,
  decode,
  eventsIn,
  hookEvent,
  latestBlock,
  rangeOf,
  rcEvent,
  sameAddress,
  topicNum,
  type ReadContext,
} from './context.ts';
import { scanBackward, scanForward } from './logs.ts';
import { blockNear, blocksIn, fetchBlockTime, fetchRawBlock } from './time.ts';
import type { MoveTrace } from './types.ts';

// The clearing contract plans a move under one id and sends it to both hooks: `InventoryMove(asset, from, to,
// amount, id)` on Lasna; `teleportOut(id)` / `bridgeUsdcOut(id)` on the sending chain; then `teleportIn(id)`, or,
// once CCTP has minted the USDC, `absorbUsdc(id)` on the receiving chain (`Operations._startMove`,
// `_teleportIn`, `_absorb`). So the move's id is the teleport or bridge id on both legs, and the legs join by id.
const LEGS = {
  gETH: { out: ['TeleportedOut'], failed: ['TeleportFailed'], in: ['TeleportedIn'] },
  USDC: { out: ['UsdcBridgedOut'], failed: ['BridgeFailed'], in: ['UsdcAbsorbed'] },
} as const;

/** How long after it is planned a move's burn is looked for, and its landing (CCTP attestation can be slow). */
const OUT_SPAN_SEC = 600;
const IN_SPAN_SEC = 1800;
/** Lasna's clock trails the origin chains by a second or two; windows open a minute early. */
const EARLY_SEC = 60;

type Ref = { number: bigint; tsSec: number };

async function firstLeg(
  ctx: ReadContext,
  chain: ChainKey,
  names: readonly string[],
  id: bigint,
  ref: Ref,
  atSec: number,
  spanSec: number,
): Promise<{ log: Log; name: string } | undefined> {
  const client = ctx.clients[chain];
  const hook = ctx.deployment.chains[chain].hook;
  const at = blockNear(chain, ref, atSec);
  const from = at > blocksIn(chain, EARLY_SEC) ? at - blocksIn(chain, EARLY_SEC) : 0n;
  const end = at + blocksIn(chain, spanSec);
  const to = end < ref.number ? end : ref.number;
  if (to < from) return undefined;
  const logs = await scanForward(
    client,
    { address: hook, topics: [names.map(hookEvent), topicNum(id)], fromBlock: from, toBlock: to },
    { maxRange: rangeOf(ctx, chain), done: (l) => l.length > 0 },
  );
  const log = logs.find((l) => sameAddress(l.address, hook));
  const name = log ? decode(gemelHookAbi, log)?.eventName : undefined;
  return log && name ? { log, name } : undefined;
}

async function moveTrace(ctx: ReadContext, planned: Log, refs: Record<ChainKey, Ref>, aborted: Set<string>): Promise<MoveTrace> {
  const a = decode(gemelClearingAbi, planned)!.args;
  const asset = Number(a.asset) === 0 ? 'gETH' : 'USDC';
  const id = a.id as bigint;
  const fromChain = chainOfIndex(Number(a.fromChain));
  const toChain = chainOfIndex(Number(a.toChain));
  const move: MoveTrace = {
    asset,
    id,
    fromChain,
    toChain,
    amount: a.amount as bigint,
    requestedLasnaBlock: planned.blockNumber!,
    status: 'requested',
  };
  // The Lasna header only places the search windows; every time below is an origin-chain block time.
  const header = await fetchRawBlock(ctx.clients.lasna, planned.blockNumber!, { sleep: ctx.sleep });
  const plannedSec = hexToNumber(header.timestamp);
  const legs = LEGS[asset];

  const out = await firstLeg(ctx, fromChain, [...legs.out, ...legs.failed], id, refs[fromChain], plannedSec, OUT_SPAN_SEC);
  if (out) {
    move.outTx = out.log.transactionHash!;
    move.outTsMs = (await fetchBlockTime(ctx.clients[fromChain], fromChain, out.log.blockNumber!, { sleep: ctx.sleep })).tsMs;
    move.status = (legs.failed as readonly string[]).includes(out.name) ? 'failed' : 'out';
  }
  if (move.status === 'out') {
    const landed = await firstLeg(ctx, toChain, legs.in, id, refs[toChain], plannedSec, IN_SPAN_SEC);
    if (landed) {
      move.inTx = landed.log.transactionHash!;
      move.inTsMs = (await fetchBlockTime(ctx.clients[toChain], toChain, landed.log.blockNumber!, { sleep: ctx.sleep })).tsMs;
      move.status = 'in';
      move.latencyMs = move.inTsMs - move.outTsMs!;
    }
  }
  // A move the owner wrote off never lands as itself.
  if (move.status !== 'in' && aborted.has(`${a.asset}:${id}`)) move.status = 'failed';
  return move;
}

/**
 * The `limit` most recent inventory moves, newest first, each joined to its burn and its landing. With
 * `lookbackBlocks`, only moves planned within that many Lasna blocks of the head are looked for.
 */
export async function inventoryMoves(ctx: ReadContext, limit: number, opts: { lookbackBlocks?: bigint } = {}): Promise<MoveTrace[]> {
  if (limit <= 0) return [];
  const lasna = ctx.clients.lasna;
  const rc = ctx.deployment.lasna.rc;
  const head = await latestBlock(lasna);
  const deploy = ctx.deployment.lasna.deployBlock;
  const oldest = opts.lookbackBlocks !== undefined && head - opts.lookbackBlocks > deploy ? head - opts.lookbackBlocks : deploy;
  const isMove = (l: Log) => decode(gemelClearingAbi, l)?.eventName === 'InventoryMove';
  const logs = await scanBackward(
    lasna,
    { address: rc, topics: [[rcEvent('InventoryMove'), rcEvent('MoveAborted')]], fromBlock: oldest, toBlock: head },
    { maxRange: rangeOf(ctx, 'lasna'), enough: (l) => l.filter(isMove).length >= limit },
  );
  const aborted = new Set(eventsIn(gemelClearingAbi, rc, 'MoveAborted', logs).map((l) => `${l.decoded.args.asset}:${l.decoded.args.id}`));
  const planned = logs.filter(isMove).slice(-limit).reverse();
  if (planned.length === 0) return [];

  const heads = await Promise.all(CHAIN_KEYS.map((c) => fetchRawBlock(ctx.clients[c], 'latest', { sleep: ctx.sleep })));
  const refs = Object.fromEntries(
    CHAIN_KEYS.map((c, i) => [c, { number: BigInt(heads[i].number), tsSec: hexToNumber(heads[i].timestamp) }]),
  ) as Record<ChainKey, Ref>;
  const moves: MoveTrace[] = [];
  for (const l of planned) moves.push(await moveTrace(ctx, l, refs, aborted));
  return moves;
}

