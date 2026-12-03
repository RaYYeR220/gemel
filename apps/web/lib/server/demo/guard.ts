import 'server-only';
import type { ChainKey, GemelStatus, Holdings, Side } from '@gemel/sdk';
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

export interface GuardInput {
  status: GemelStatus;
  /** The status is the last one read before the chains stopped answering. */
  stale: boolean;
  /** The signer's balances on each chain the action touches. */
  holdings: Partial<Record<ChainKey, Holdings>>;
  rcFloorWei: bigint;
}

const chainsOf = (chain: ChainKey | 'both'): ChainKey[] => (chain === 'both' ? ['base', 'unichain'] : [chain]);

/**
 * Whether the demo may send on `chain` now. Refuses on stale reads, a paused pool, a clearing contract in debt or
 * under the lREACT floor, a hook owing its callback proxy, or a signer that cannot pay. With `spend`, the signer is
 * held to the floor in each input the orders actually take (and to their total, if larger); without it, to every floor.
 */
export function evaluateGuard(input: GuardInput, chain: ChainKey | 'both', spend?: readonly Spend[]): GuardResult {
  const { status, stale, holdings, rcFloorWei } = input;
  const chains = chainsOf(chain);
  if (stale) return { ok: false, reason: 'stale' };
  if (status.rc.paused) return { ok: false, reason: 'paused' };
  if (status.rc.debt > 0n) return { ok: false, reason: 'rc-debt' };
  if (status.rc.balance < rcFloorWei) return { ok: false, reason: 'rc-balance' };
  if (chains.some((c) => status.chains[c].proxyDebt > 0n)) return { ok: false, reason: 'proxy-debt' };
  for (const c of chains) {
    const h = holdings[c];
    if (!h) return { ok: false, reason: 'stale' };
    if (h.eth < SIGNER_FLOOR.eth) return { ok: false, reason: 'signer-funds' };
    if (!spend) {
      if (h.usdc < SIGNER_FLOOR.usdc || h.gEth < SIGNER_FLOOR.gEth) return { ok: false, reason: 'signer-funds' };
      continue;
    }
    const mine = spend.filter((s) => s.chain === c);
    const need = (side: Side) => mine.filter((s) => s.side === side).reduce((a, s) => a + s.amountIn, 0n);
    const [usdc, gEth] = [need('buy'), need('sell')];
    const short = (held: bigint, needed: bigint, floor: bigint) => needed > 0n && held < (needed > floor ? needed : floor);
    if (short(h.usdc, usdc, SIGNER_FLOOR.usdc) || short(h.gEth, gEth, SIGNER_FLOOR.gEth)) {
      return { ok: false, reason: 'signer-funds' };
    }
  }
  return { ok: true };
}

/** How long the signer's balances are reused; each send forgets them early. */
const HOLDINGS_TTL_MS = 2_000;

export async function demoStatus(): Promise<{ status: GemelStatus; stale: boolean }> {
  // The same entry the state route serves, so a click reads no more than the page already does.
  const r = await cached('state', 1000, () => getGemel().status());
  return { status: r.value, stale: r.stale };
}

export async function signerHoldings(chain: ChainKey): Promise<{ value: Holdings; stale: boolean }> {
  const r = await cached(`demo:holdings:${chain}`, HOLDINGS_TTL_MS, () => getDemoSigner().holdings(chain));
  return { value: r.value, stale: r.stale };
}

/** Gathers what `evaluateGuard` needs; a read with no value yet makes the answer `stale`. */
export async function guardInput(chain: ChainKey | 'both'): Promise<GuardInput | undefined> {
  try {
    const [s, ...hs] = await Promise.all([demoStatus(), ...chainsOf(chain).map((c) => signerHoldings(c))]);
    const holdings: Partial<Record<ChainKey, Holdings>> = {};
    chainsOf(chain).forEach((c, i) => (holdings[c] = hs[i].value));
    return { status: s.status, stale: s.stale || hs.some((h) => h.stale), holdings, rcFloorWei: demoConfig().rcFloorWei };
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
