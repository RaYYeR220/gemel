import { encodeFunctionData, type Address, type Hex } from 'viem';
import { gemelHookAbi, gemelTokenAbi } from '../abi/index.ts';
import type { ChainDeployment } from '../types.ts';

const UINT128_MAX = 2n ** 128n - 1n;

export class ZeroDeposit extends Error {
  constructor() {
    super('a deposit needs gETH, USDC or both');
    this.name = 'ZeroDeposit';
  }
}

export class ZeroShares extends Error {
  constructor() {
    super('a withdraw needs a positive share amount');
    this.name = 'ZeroShares';
  }
}

const u128 = (name: string, v: bigint) => {
  if (v < 0n || v > UINT128_MAX) throw new RangeError(`${name} ${v} is outside uint128`);
  return v;
};

export interface Call {
  to: Address;
  data: Hex;
}

/** Add liquidity on one chain: `baseAmount` gETH and `quoteAmount` USDC (one may be 0). Shares are minted on Reactive. */
export function depositCall(chain: ChainDeployment, baseAmount: bigint, quoteAmount: bigint): Call {
  if (baseAmount === 0n && quoteAmount === 0n) throw new ZeroDeposit();
  return {
    to: chain.hook,
    data: encodeFunctionData({ abi: gemelHookAbi, functionName: 'deposit', args: [u128('baseAmount', baseAmount), u128('quoteAmount', quoteAmount)] }),
  };
}

/** Ask to redeem `shares` for both assets on this chain, at no less than the minimums. Paid later as `LpPaid`. */
export function requestWithdrawCall(chain: ChainDeployment, shares: bigint, minBase: bigint, minQuote: bigint): Call {
  if (shares === 0n) throw new ZeroShares();
  return {
    to: chain.hook,
    data: encodeFunctionData({
      abi: gemelHookAbi,
      functionName: 'requestWithdraw',
      args: [u128('shares', shares), u128('minBase', minBase), u128('minQuote', minQuote)],
    }),
  };
}

/** Return an order's input to its recipient once the clearing can no longer fill it. Anyone may call it. */
export function reclaimCall(chain: ChainDeployment, orderId: bigint): Call {
  return { to: chain.hook, data: encodeFunctionData({ abi: gemelHookAbi, functionName: 'reclaim', args: [orderId] }) };
}

/** 0.01 test gETH, once an hour per address. */
export function faucetCall(chain: ChainDeployment): Call {
  return { to: chain.gEth, data: encodeFunctionData({ abi: gemelTokenAbi, functionName: 'faucet' }) };
}
