import type { Address, Hex } from 'viem';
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

/** Reactive callback proxies: the only sender a hook accepts settlements from. */
export const CALLBACK_PROXY: Record<ChainKey, Address> = {
  base: '0x476F44b11F5C942c58f4c8E3d0300E5710743585',
  unichain: '0x775c9B990ADe401060B78D0e98684eEf8d2466C1',
};

/** Circle CCTP v2, same addresses on both testnets. */
export const TOKEN_MESSENGER_V2: Address = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';
export const MESSAGE_TRANSMITTER_V2: Address = '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275';
export const CCTP_DOMAIN: Record<ChainKey, number> = { base: 6, unichain: 10 };
/** TokenMessengerV2 MintAndWithdraw(address,uint256,address,uint256). */
export const MINT_AND_WITHDRAW_TOPIC0: Hex = '0x50c55e915134d457debfa58eb6f4342956f8b0616d51a89a3659360178e1ab63';

/** Reactive cron emitter and its every-block topic. */
export const CRON_EMITTER: Address = '0x0000000000000000000000000000000000fffFfF';
export const CRON1_TOPIC0: Hex = '0xf02d6ea5c22a71cffe930a4523fcb4f129be6c804db50e4202fb4e0b07ccb514';

export const LASNA_RPC = 'https://lasna-rpc.rnk.dev/';
export const LASNA_EXPLORER = 'https://lasna.reactscan.net';
