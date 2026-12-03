import type { Address, Hex } from 'viem';
import type { ChainKey } from './results.ts';

export type { ChainKey, Side } from './results.ts';

export type Instance = 'main' | 'ab7';

/** Position of each chain in the clearing contract chain index. */
export const CHAIN_INDEX: Record<ChainKey, 0 | 1> = { base: 0, unichain: 1 };

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export interface ChainDeployment {
  chainId: number;
  hook: Address;
  gEth: Address;
  usdc: Address;
  poolKey: PoolKey;
  deployBlock: bigint;
}

export interface Deployment {
  instance: Instance;
  lasna: { rc: Address; engine: Address; operations?: Address; lpOps?: Address; deployBlock: bigint };
  chains: Record<ChainKey, ChainDeployment>;
}

export interface ControlDeployment {
  chains: Record<ChainKey, { poolKey: PoolKey; poolId: Hex; liquidity: bigint; deployBlock: bigint }>;
}
