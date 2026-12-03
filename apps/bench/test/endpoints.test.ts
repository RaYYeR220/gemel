import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SwapRouteResult } from '@gemel/sdk';
import { endpointRecord, endpoints } from '../src/spike/endpoints.ts';

describe('swap route endpoints', () => {
  it('endpointRecord_keepsOriginsOnly: keys in userinfo, path or query never reach the record', () => {
    const env = {
      GEMEL_RPC_BASE: 'https://user:pw@base.example.com/v2/SECRETKEY?apikey=SECRET2',
      GEMEL_RPC_BASE_SEND: 'https://send.example.com/rpc/SECRET3',
    };
    expect(endpoints('base', env)).toEqual({ read: env.GEMEL_RPC_BASE, send: env.GEMEL_RPC_BASE_SEND });
    const rec = endpointRecord('base', env);
    expect(rec).toEqual({ read: 'https://base.example.com', send: 'https://send.example.com', custom: true });
    expect(JSON.stringify(rec)).not.toMatch(/SECRET|user|pw|apikey/);
    // The read override never redirects sends: those have their own variable.
    expect(endpointRecord('unichain', { GEMEL_RPC_UNICHAIN: 'https://uni.example.com/SECRET' })).toEqual({
      read: 'https://uni.example.com',
      send: 'https://sepolia.unichain.org',
      custom: true,
    });
    expect(endpoints('unichain', { GEMEL_RPC_UNICHAIN_SEND: 'https://uni-send.example.com/SECRET' })).toEqual({
      read: 'https://sepolia.unichain.org',
      send: 'https://uni-send.example.com/SECRET',
    });
  });

  it('endpointRecord_defaults_matchCommittedResult', () => {
    const committed = SwapRouteResult.parse(
      JSON.parse(readFileSync(fileURLToPath(new URL('../../../results/raw/swap-route.json', import.meta.url)), 'utf8')),
    );
    expect(committed.inputs.rpc).toEqual({ base: endpointRecord('base', {}), unichain: endpointRecord('unichain', {}) });
  });
});
