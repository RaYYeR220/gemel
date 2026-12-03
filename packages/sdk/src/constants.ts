import type { Address } from 'viem';
import type { ChainKey } from './results.ts';

export const MIN_BUY_IN = 100_000n; // 0.1 USDC (6 decimals)
export const MIN_SELL_IN = 10n ** 14n; // 0.0001 gETH
export const FEE_PIPS = 3000;
export const Q96 = 2n ** 96n;

export const REACTIVE_SYSTEM: Address = '0x8888888888888888888888888888888888888888';
export const PERMIT2: Address = '0x000000000022D473030F116dDEE9F6B43aC78BA3';

export const POOL_MANAGER: Record<ChainKey, Address> = {
  base: '0x05E73354cFDd6745C338b50BcFDfA3Aa6fA03408',
  unichain: '0x00b036b58a818b1bc34d502d3fe730db729e62ac',
};
export const UNIVERSAL_ROUTER: Record<ChainKey, Address> = {
  base: '0x492e6456d9528771018deb9e87ef7750ef184104',
  unichain: '0xf70536b3bcc1bd1a972dc186a2cf84cc6da6be5d',
};
export const POOL_SWAP_TEST: Record<ChainKey, Address> = {
  base: '0x8b5bcc363dde2614281ad875bad385e0a785d3b9',
  unichain: '0x9140a78c1a137c7ff1c151ec8231272af78a99a4',
};
export const POOL_MODIFY_LIQUIDITY_TEST: Record<ChainKey, Address> = {
  base: '0x37429cd17cb1454c34e7f50b09725202fd533039',
  unichain: '0x5fa728c0a5cfd51bee4b060773f50554c0c8a7ab',
};
export const STATE_VIEW: Record<ChainKey, Address> = {
  base: '0x571291b572ed32ce6751a2cb2486ebee8defb9b4',
  unichain: '0xc199f1072a74d4e905aba1a84d9a45e2546b6222',
};
export const USDC: Record<ChainKey, Address> = {
  base: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  unichain: '0x31d0220469e10c4E71834a79b1f276d740d3768F',
};
