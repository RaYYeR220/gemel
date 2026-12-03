import 'server-only';
import { createPublicClient, http, type PublicClient } from 'viem';
import { CHAINS, gemelClearingAbi, loadDeployment, readRpcUrl, type ChainKey, type GemelStatus, type Holdings, type Side } from '@gemel/sdk';
import type { GuardReason } from '@/lib/dto';
import { cached } from '@/lib/server/cache';
import { getGemel } from '@/lib/server/gemel';
import { demoConfig } from './limits.ts';
import { getDemoSigner } from './signer.ts';

/** The least the signer keeps on a chain before it stops: 0.5 USDC, 0.0003 gETH, 0.0005 ETH for gas. */
export const SIGNER_FLOOR = { usdc: 500_000n, gEth: 300_000_000_000_000n, eth: 500_000_000_000_000n } as const;

/** One order an action is about to send: its input leaves the signer on `chain`. */
export interface Spend {
  chain: ChainKey;
  side: Side;
  amountIn: bigint;
}

export type GuardResult = { ok: true } | { ok: false; reason: GuardReason };

/** The clearing contract's gETH move slot: a move under way, or a pause after a failed one, holds the next one back. */
export interface MoveGate {
  /** 0 none, 1 sent, 2 burned, 3 landing (`Operations.MOVE_*`). */
  phase: number;
  id: bigint;
  from: number;
  to: number;
  amount: bigint;
  /** No new move starts before this Lasna block. */
  readyBlock: bigint;
  lasnaBlock: bigint;
}

export interface GuardInput {
  status: GemelStatus;
  /** The status is the last one read before the chains stopped answering. */
  stale: boolean;
  /** When the status was read from the chains. */
  asOfMs: number;
  /** The signer's balances on each chain the action touches. */
  holdings: Partial<Record<ChainKey, Holdings>>;
  rcFloorWei: bigint;
  /** The gETH move slot, when it could be read. */
  moveGate?: MoveGate;
}

const chainsOf = (chain: ChainKey | 'both'): ChainKey[] => (chain === 'both' ? ['base', 'unichain'] : [chain]);

/**
 * Whether the service may take an order on `chain` now: fresh reads, a pool that is not paused, a clearing contract out
 * of debt and above its lREACT floor, and no hook on the chains the action touches owing its callback proxy (a hook's
 * debt only delays its own fills).
 */
export function serviceGuard(input: Pick<GuardInput, 'status' | 'stale' | 'rcFloorWei'>, chain: ChainKey | 'both'): GuardResult {
  const { status, stale, rcFloorWei } = input;
  if (stale) return { ok: false, reason: 'stale' };
  if (status.rc.paused) return { ok: false, reason: 'paused' };
  if (status.rc.debt > 0n) return { ok: false, reason: 'rc-debt' };
  if (status.rc.balance < rcFloorWei) return { ok: false, reason: 'rc-balance' };
  if (chainsOf(chain).some((c) => status.chains[c].proxyDebt > 0n)) return { ok: false, reason: 'proxy-debt' };
  return { ok: true };
}

/**
 * Whether the signer can pay for `spend` on `chain`: gas on each chain it touches, and, in each input the orders
 * take, at least the floor or their total if larger. Without `spend`, every floor applies.
 */
export function fundsGuard(holdings: Partial<Record<ChainKey, Holdings>>, chain: ChainKey | 'both', spend?: readonly Spend[]): GuardResult {
  for (const c of chainsOf(chain)) {
    const h = holdings[c];
    if (!h) return { ok: false, reason: 'stale' };
    if (h.eth < SIGNER_FLOOR.eth) return { ok: false, reason: 'signer-funds' };
    if (!spend) {
      if (h.usdc < SIGNER_FLOOR.usdc || h.gEth < SIGNER_FLOOR.gEth) return { ok: false, reason: 'signer-funds' };
      continue;
    }
    const mine = spend.filter((s) => s.chain === c);
    const need = (side: Side) => mine.filter((s) => s.side === side).reduce((a, s) => a + s.amountIn, 0n);
    const short = (held: bigint, needed: bigint, floor: bigint) => needed > 0n && held < (needed > floor ? needed : floor);
    if (short(h.usdc, need('buy'), SIGNER_FLOOR.usdc) || short(h.gEth, need('sell'), SIGNER_FLOOR.gEth)) {
      return { ok: false, reason: 'signer-funds' };
    }
  }
  return { ok: true };
}

/** `serviceGuard`, then `fundsGuard` against the holdings in `input`. */
export function evaluateGuard(input: GuardInput, chain: ChainKey | 'both', spend?: readonly Spend[]): GuardResult {
  const service = serviceGuard(input, chain);
  return service.ok ? fundsGuard(input.holdings, chain, spend) : service;
}

/** How long the signer's balances are reused for the pre-check; inside the signer lock they are read afresh. */
const HOLDINGS_TTL_MS = 2_000;

export async function demoStatus(): Promise<{ status: GemelStatus; stale: boolean; asOfMs: number }> {
  // The same entry the state route serves, so a click reads no more than the page already does.
  const r = await cached('state', 1000, () => getGemel().status());
  return { status: r.value, stale: r.stale, asOfMs: r.asOfMs };
}

export async function signerHoldings(chain: ChainKey): Promise<{ value: Holdings; stale: boolean }> {
  const r = await cached(`demo:holdings:${chain}`, HOLDINGS_TTL_MS, () => getDemoSigner().holdings(chain));
  return { value: r.value, stale: r.stale };
}

let lasna: PublicClient | undefined;

/** The clearing contract's gETH move slot and Lasna's head, read together. */
export async function readMoveGate(): Promise<MoveGate> {
  lasna ??= createPublicClient({ chain: CHAINS.lasna, transport: http(readRpcUrl('lasna')) }) as PublicClient;
  const rc = loadDeployment('main').lasna.rc;
  const [m, lasnaBlock] = await Promise.all([
    lasna.readContract({ address: rc, abi: gemelClearingAbi, functionName: 'moveOf', args: [0] }),
    lasna.getBlockNumber(),
  ]);
  return { phase: m.phase, id: m.id, from: m.from, to: m.to, amount: m.amount, readyBlock: BigInt(m.readyBlock), lasnaBlock };
}

/** Gathers what the guards need; a read with no value yet leaves no input at all (the caller answers `stale`). */
export async function guardInput(chain: ChainKey | 'both'): Promise<GuardInput | undefined> {
  try {
    const gate = cached('demo:move-gate', 2_000, readMoveGate).catch(() => undefined);
    const [s, ...hs] = await Promise.all([demoStatus(), ...chainsOf(chain).map((c) => signerHoldings(c))]);
    const holdings: Partial<Record<ChainKey, Holdings>> = {};
    chainsOf(chain).forEach((c, i) => (holdings[c] = hs[i].value));
    const g = await gate;
    return {
      status: s.status,
      stale: s.stale || hs.some((h) => h.stale),
      asOfMs: s.asOfMs,
      holdings,
      rcFloorWei: demoConfig().rcFloorWei,
      ...(g && !g.stale ? { moveGate: g.value } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Whether the demo may send on `chain` now; see `evaluateGuard`. */
export async function checkService(chain: ChainKey | 'both', spend?: readonly Spend[]): Promise<GuardResult> {
  const input = await guardInput(chain);
  if (!input) return { ok: false, reason: 'stale' };
  return evaluateGuard(input, chain, spend);
}
