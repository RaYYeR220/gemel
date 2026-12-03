import { concatHex, encodeAbiParameters, encodeFunctionData, getAddress, type Address, type Hex } from 'viem';
import { poolSwapTestAbi, universalRouterAbi } from '../abi/index.ts';
import { POOL_SWAP_TEST, UNIVERSAL_ROUTER } from '../constants.ts';
import type { ChainKey, Side, SwapRoute } from '../results.ts';
import type { PoolKey } from '../types.ts';

export type { SwapRoute } from '../results.ts';

/**
 * The router each chain's swaps go through. Uniswap's Universal Router carries the order on both testnets
 * (`results/raw/swap-route.json` holds the live swap that settled it).
 */
export const SWAP_ROUTE: Record<ChainKey, SwapRoute> = { base: 'universal-router', unichain: 'universal-router' };

/** Universal Router command that runs a v4 action plan. */
export const UR_V4_SWAP = 0x10;
/** v4-periphery `Actions` used here. */
export const V4_ACTIONS = { SWAP_EXACT_IN_SINGLE: 0x06, SETTLE_ALL: 0x0c, TAKE_ALL: 0x0f } as const;

/** v4-core `TickMath` bounds; the PoolSwapTest route passes one step inside them as a no-limit swap. */
export const MIN_SQRT_PRICE = 4295128739n;
export const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;

/** One exact-input swap into a pool, as a router takes it. */
export interface RouteSwap {
  poolKey: PoolKey;
  zeroForOne: boolean;
  amountIn: bigint;
  hookData: Hex;
  /** Universal Router transaction deadline, unix seconds. PoolSwapTest has none. */
  routerDeadline: number;
  /**
   * End the plan with TAKE_ALL of the output currency. The hook pays nothing in the swap itself (the fill comes
   * later), so the plan settles without it.
   */
  takeAll?: boolean;
}

const POOL_KEY_COMPONENTS = [
  { name: 'currency0', type: 'address' },
  { name: 'currency1', type: 'address' },
  { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' },
  { name: 'hooks', type: 'address' },
] as const;

/** `IV4Router.ExactInputSingleParams`, laid out as `abi.encode(params)`. */
const EXACT_INPUT_SINGLE = [
  {
    type: 'tuple',
    components: [
      { name: 'poolKey', type: 'tuple', components: POOL_KEY_COMPONENTS },
      { name: 'zeroForOne', type: 'bool' },
      { name: 'amountIn', type: 'uint128' },
      { name: 'amountOutMinimum', type: 'uint128' },
      { name: 'hookData', type: 'bytes' },
    ],
  },
] as const;

const CURRENCY_AMOUNT = [{ type: 'address' }, { type: 'uint256' }] as const;

const sameAddress = (a: Address, b: Address) => getAddress(a) === getAddress(b);

/** A buy pays USDC in, so it swaps zero-for-one exactly when USDC is the pool's currency0. */
export function zeroForOneFor(poolKey: PoolKey, usdc: Address, side: Side): boolean {
  const usdcIsZero = sameAddress(poolKey.currency0, usdc);
  return side === 'buy' ? usdcIsZero : !usdcIsZero;
}

export function routerAddress(route: SwapRoute, chain: ChainKey): Address {
  return route === 'universal-router' ? UNIVERSAL_ROUTER[chain] : POOL_SWAP_TEST[chain];
}

/**
 * Calldata for `route`. Universal Router: `execute(0x10, [abi.encode(actions, params)], deadline)` with actions
 * SWAP_EXACT_IN_SINGLE then SETTLE_ALL of the input (pulled through Permit2). The router's own output minimum is
 * 0: the hook pays nothing in this transaction, and the order's real limit is `minOut` inside the hook data.
 */
export function encodeRouteCalldata(route: SwapRoute, s: RouteSwap): Hex {
  if (route === 'pool-swap-test') {
    return encodeFunctionData({
      abi: poolSwapTestAbi,
      functionName: 'swap',
      args: [
        s.poolKey,
        {
          zeroForOne: s.zeroForOne,
          amountSpecified: -s.amountIn,
          sqrtPriceLimitX96: s.zeroForOne ? MIN_SQRT_PRICE + 1n : MAX_SQRT_PRICE - 1n,
        },
        { takeClaims: false, settleUsingBurn: false },
        s.hookData,
      ],
    });
  }
  const input = s.zeroForOne ? s.poolKey.currency0 : s.poolKey.currency1;
  const output = s.zeroForOne ? s.poolKey.currency1 : s.poolKey.currency0;
  const actions: number[] = [V4_ACTIONS.SWAP_EXACT_IN_SINGLE, V4_ACTIONS.SETTLE_ALL];
  const params: Hex[] = [
    encodeAbiParameters(EXACT_INPUT_SINGLE, [
      { poolKey: s.poolKey, zeroForOne: s.zeroForOne, amountIn: s.amountIn, amountOutMinimum: 0n, hookData: s.hookData },
    ]),
    encodeAbiParameters(CURRENCY_AMOUNT, [input, s.amountIn]),
  ];
  if (s.takeAll) {
    actions.push(V4_ACTIONS.TAKE_ALL);
    params.push(encodeAbiParameters(CURRENCY_AMOUNT, [output, 0n]));
  }
  const plan = encodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes[]' }],
    [concatHex(actions.map((a) => `0x${a.toString(16).padStart(2, '0')}` as Hex)), params],
  );
  return encodeFunctionData({
    abi: universalRouterAbi,
    functionName: 'execute',
    args: [`0x${UR_V4_SWAP.toString(16)}`, [plan], BigInt(s.routerDeadline)],
  });
}
