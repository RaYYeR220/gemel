import { defineChain, type Chain, type Hex } from 'viem';
import type { ChainKey } from './results.ts';

const env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {};

/**
 * Every RPC can be overridden with GEMEL_RPC_<NAME>. `GEMEL_RPC_BASE` and `GEMEL_RPC_UNICHAIN` are the read endpoints
 * (logs, views, receipts); `GEMEL_RPC_BASE_SEND` and `GEMEL_RPC_UNICHAIN_SEND` are where transactions go.
 */
export const rpcUrl = (
  name: 'BASE' | 'BASE_SEND' | 'UNICHAIN' | 'UNICHAIN_SEND' | 'LASNA' | 'BASE_MAINNET' | 'UNICHAIN_MAINNET',
  fallback: string,
): string => env[`GEMEL_RPC_${name}`] || fallback;

export const RPC_DEFAULTS = {
  base: 'https://base-sepolia-rpc.publicnode.com',
  baseSend: 'https://sepolia.base.org',
  unichain: 'https://sepolia.unichain.org',
  unichainSend: 'https://sepolia.unichain.org',
  lasna: 'https://lasna-rpc.rnk.dev/',
  baseMainnet: 'https://base-rpc.publicnode.com',
  unichainMainnet: 'https://mainnet.unichain.org',
} as const;

/**
 * Where transactions go: Base Sepolia's own endpoint (fast to accept, but its 200-block log cap rules it out for
 * reads), Unichain Sepolia's public RPC. Reads use `readRpcUrl` (the endpoint in `CHAINS[chain]`).
 */
export const sendRpcUrl = (chain: ChainKey): string =>
  chain === 'base' ? rpcUrl('BASE_SEND', RPC_DEFAULTS.baseSend) : rpcUrl('UNICHAIN_SEND', RPC_DEFAULTS.unichainSend);

/** Where logs, views and receipts are read. */
export const readRpcUrl = (chain: ChainKey | 'lasna'): string =>
  chain === 'base'
    ? rpcUrl('BASE', RPC_DEFAULTS.base)
    : chain === 'unichain'
      ? rpcUrl('UNICHAIN', RPC_DEFAULTS.unichain)
      : rpcUrl('LASNA', RPC_DEFAULTS.lasna);

/** eth_getLogs spans to use per public endpoint (each is below the measured cap). */
export const LOG_RANGE: Record<ChainKey | 'lasna', number> = { base: 2000, unichain: 1000, lasna: 10000 };

const native = (name: string, symbol: string) => ({ name, symbol, decimals: 18 });

export const CHAINS = {
  base: defineChain({
    id: 84532,
    name: 'Base Sepolia',
    nativeCurrency: native('Ether', 'ETH'),
    rpcUrls: { default: { http: [rpcUrl('BASE', RPC_DEFAULTS.base)] } },
    blockExplorers: { default: { name: 'Basescan', url: 'https://sepolia.basescan.org' } },
    testnet: true,
  }),
  unichain: defineChain({
    id: 1301,
    name: 'Unichain Sepolia',
    nativeCurrency: native('Ether', 'ETH'),
    rpcUrls: { default: { http: [rpcUrl('UNICHAIN', RPC_DEFAULTS.unichain)] } },
    blockExplorers: { default: { name: 'Uniscan', url: 'https://sepolia.uniscan.xyz' } },
    testnet: true,
  }),
  lasna: defineChain({
    id: 5318007,
    name: 'Reactive Lasna',
    nativeCurrency: native('Reactive', 'lREACT'),
    rpcUrls: { default: { http: [rpcUrl('LASNA', RPC_DEFAULTS.lasna)] } },
    blockExplorers: { default: { name: 'Reactscan', url: 'https://lasna.reactscan.net' } },
    testnet: true,
  }),
} satisfies Record<ChainKey | 'lasna', Chain>;

const explorerBase = (chain: ChainKey | 'lasna'): string => CHAINS[chain].blockExplorers.default.url;

export const explorerTx = (chain: ChainKey | 'lasna', hash: Hex): string => `${explorerBase(chain)}/tx/${hash}`;
export const explorerAddress = (chain: ChainKey | 'lasna', addr: string): string => `${explorerBase(chain)}/address/${addr}`;
