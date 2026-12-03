import { RPC_DEFAULTS, type ChainKey } from '@gemel/sdk';
import { rpcOrigin } from '../fetch/tape.ts';

type Env = Record<string, string | undefined>;

// Same variables and defaults as the SDK's `rpcUrl` / `sendRpcUrl`.
const READ: Record<ChainKey, { env: string; url: string }> = {
  base: { env: 'GEMEL_RPC_BASE', url: RPC_DEFAULTS.base },
  unichain: { env: 'GEMEL_RPC_UNICHAIN', url: RPC_DEFAULTS.unichain },
};
const SEND: Record<ChainKey, { env: string; url: string }> = {
  base: { env: 'GEMEL_RPC_BASE_SEND', url: RPC_DEFAULTS.baseSend },
  unichain: { env: 'GEMEL_RPC_UNICHAIN_SEND', url: RPC_DEFAULTS.unichainSend },
};

/** Full endpoint URLs to talk to. Never written to a results file: an override may carry a key. */
export function endpoints(chain: ChainKey, env: Env = process.env): { read: string; send: string } {
  return { read: env[READ[chain].env] || READ[chain].url, send: env[SEND[chain].env] || SEND[chain].url };
}

/** Provenance form of `endpoints`: origins only, and `custom` when either one came from an override. */
export function endpointRecord(chain: ChainKey, env: Env = process.env): { read: string; send: string; custom?: true } {
  const e = endpoints(chain, env);
  const custom = !!env[READ[chain].env] || !!env[SEND[chain].env];
  return { read: rpcOrigin(e.read), send: rpcOrigin(e.send), ...(custom ? { custom: true as const } : {}) };
}
