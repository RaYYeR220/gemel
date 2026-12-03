import { decodeAbiParameters, encodeAbiParameters, type Address, type Hex } from 'viem';

/** What the hook reads from every swap: `abi.encode(address recipient, uint128 minOut, uint40 deadline)`. */
export const HOOK_DATA_PARAMS = [
  { name: 'recipient', type: 'address' },
  { name: 'minOut', type: 'uint128' },
  { name: 'deadline', type: 'uint40' },
] as const;

/** The hook refuses any other length. */
export const HOOK_DATA_BYTES = 96;

/**
 * Hook data for one order. `minOut` is the least the fill may pay (0 = any price); `deadline` is 0 for a market
 * order, else the unix second until which a limit order may rest.
 */
export function encodeHookData(recipient: Address, minOut: bigint, deadline: number): Hex {
  return encodeAbiParameters(HOOK_DATA_PARAMS, [recipient, minOut, deadline]);
}

export function decodeHookData(data: Hex): { recipient: Address; minOut: bigint; deadline: number } {
  const [recipient, minOut, deadline] = decodeAbiParameters(HOOK_DATA_PARAMS, data);
  return { recipient, minOut, deadline };
}
