import { encodeFunctionData, maxUint256, type Address, type Hex, type PublicClient } from 'viem';
import { erc20Abi, permit2Abi } from '../abi/index.ts';
import { PERMIT2 } from '../constants.ts';
import type { SwapRoute } from '../results.ts';

/** Permit2 never counts a grant of the uint160 maximum down. */
export const PERMIT2_MAX_AMOUNT = 2n ** 160n - 1n;
/** How long a Permit2 grant to the router lasts, and how close to expiry it is renewed. */
export const PERMIT2_TTL_SEC = 30 * 86_400;
export const PERMIT2_RENEW_SEC = 86_400;
/** An ERC-20 allowance below this is raised back to the maximum (USDC counts even a maximum allowance down). */
export const ALLOWANCE_FLOOR = 2n ** 128n;

/** One approval a trader still lacks, with the read that shows it took effect. */
export interface ApprovalNeed {
  what: string;
  to: Address;
  data: Hex;
  isSet: (client: PublicClient) => Promise<boolean>;
}

/**
 * The approvals `owner` still needs before `router` can pull each of `tokens` on `route`. The Universal Router pulls
 * through Permit2 (ERC-20 → Permit2, then Permit2 → router); PoolSwapTest pulls the ERC-20 directly.
 */
export async function approvalsNeeded(
  client: PublicClient,
  args: { owner: Address; route: SwapRoute; router: Address; tokens: readonly Address[]; nowSec: number },
): Promise<ApprovalNeed[]> {
  const { owner, route, router, tokens, nowSec } = args;
  const needs: ApprovalNeed[] = [];
  for (const token of tokens) {
    const spender = route === 'universal-router' ? PERMIT2 : router;
    const erc20Set = async (c: PublicClient) =>
      (await c.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] })) >= ALLOWANCE_FLOOR;
    if (!(await erc20Set(client))) {
      needs.push({
        what: `approve ${spender} for ${token}`,
        to: token,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, maxUint256] }),
        isSet: erc20Set,
      });
    }
    if (route !== 'universal-router') continue;
    const permitSet = async (c: PublicClient) => {
      const [amount, expiration] = await c.readContract({ address: PERMIT2, abi: permit2Abi, functionName: 'allowance', args: [owner, token, router] });
      return amount >= ALLOWANCE_FLOOR && expiration >= nowSec + PERMIT2_RENEW_SEC;
    };
    if (!(await permitSet(client))) {
      needs.push({
        what: `Permit2 grant to ${router} for ${token}`,
        to: PERMIT2,
        data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [token, router, PERMIT2_MAX_AMOUNT, nowSec + PERMIT2_TTL_SEC] }),
        isSet: permitSet,
      });
    }
  }
  return needs;
}
