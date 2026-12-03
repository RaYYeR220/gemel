import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { custom, decodeAbiParameters, getAddress, hexToBytes, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  BadDeadline,
  HOOK_DATA_PARAMS,
  OrderTooSmall,
  SWAP_ROUTE,
  SwapRouteResult,
  createWriter,
  encodeHookData,
  encodeRouteCalldata,
  loadDeployment,
  swapCall,
  validateSwap,
  zeroForOneFor,
  type PoolKey,
  type SwapParams,
} from '../src/index.ts';

const spike = SwapRouteResult.parse(
  JSON.parse(readFileSync(fileURLToPath(new URL('../../../results/raw/swap-route.json', import.meta.url)), 'utf8')),
);

// A throwaway key: these tests never reach a network.
const account = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const RECIPIENT: Address = '0x00000000000000000000000000000000000000aa';

function offlineWriter(nowMs = 1_800_000_000_000) {
  const request = vi.fn(async () => {
    throw new Error('no network in unit tests');
  });
  const transport = custom({ request }, { retryCount: 0 });
  const writer = createWriter({
    account,
    transports: { base: { read: transport, send: transport }, unichain: { read: transport, send: transport } },
    now: () => nowMs,
  });
  return { writer, request, nowSec: Math.floor(nowMs / 1000) };
}

describe('hook data', () => {
  it('encodeHookData_is96Bytes', () => {
    const data = encodeHookData(RECIPIENT, 123_456_789n, 1_800_000_600);
    expect(hexToBytes(data).length).toBe(96);
    const [recipient, minOut, deadline] = decodeAbiParameters(HOOK_DATA_PARAMS, data);
    expect(recipient).toBe(getAddress(RECIPIENT));
    expect(minOut).toBe(123_456_789n);
    expect(deadline).toBe(1_800_000_600);
    expect(hexToBytes(encodeHookData(RECIPIENT, 0n, 0)).length).toBe(96);
  });
});

describe('route', () => {
  it('routeCalldata_matchesSpikeTx', () => {
    const deployment = loadDeployment('main');
    for (const chain of ['base', 'unichain'] as const) {
      const s = spike.chains[chain];
      const p = s.params;
      // The bare encoder, from the recorded parameters.
      const data = encodeRouteCalldata(s.route, {
        poolKey: p.poolKey as PoolKey,
        zeroForOne: p.zeroForOne,
        amountIn: BigInt(p.amountIn),
        hookData: encodeHookData(p.recipient as Address, BigInt(p.minOut), p.hookDeadline),
        routerDeadline: p.routerDeadline,
        takeAll: p.takeAll,
      });
      expect(data, chain).toBe(s.calldata);
      // The full swap builder, from a trader's intent against the committed deployment.
      const call = swapCall(
        { chain, side: 'buy', amountIn: BigInt(p.amountIn), minOut: BigInt(p.minOut), deadline: p.hookDeadline, recipient: p.recipient as Address },
        { deployment, trader: s.trader as Address, route: s.route, routerDeadline: p.routerDeadline },
      );
      expect(call.data, chain).toBe(s.calldata);
      expect(getAddress(call.to)).toBe(getAddress(s.router));
      expect(SWAP_ROUTE[chain]).toBe(s.route);
    }
  });

  it('zeroForOne_followsCurrencyOrder', () => {
    const usdc: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
    const geth: Address = '0xc6dC642BA4268CD0223a4eeFAa75d3BFfc84814D';
    const usdcFirst: PoolKey = { currency0: usdc, currency1: geth, fee: 0, tickSpacing: 1, hooks: RECIPIENT };
    const gethFirst: PoolKey = { currency0: geth, currency1: usdc, fee: 0, tickSpacing: 1, hooks: RECIPIENT };
    for (const key of [usdcFirst, gethFirst]) {
      expect(zeroForOneFor(key, usdc, 'buy')).toBe(key.currency0 === usdc);
      expect(zeroForOneFor(key, usdc, 'sell')).toBe(key.currency0 !== usdc);
      // Case of the hex digits does not matter.
      expect(zeroForOneFor(key, usdc.toLowerCase() as Address, 'buy')).toBe(key.currency0 === usdc);
    }
  });
});

describe('local validation', () => {
  it('swap_rejectsBelowMinimum', async () => {
    const { writer, request } = offlineWriter();
    const buy: SwapParams = { chain: 'base', side: 'buy', amountIn: 99_999n };
    const sell: SwapParams = { chain: 'unichain', side: 'sell', amountIn: 10n ** 14n - 1n };
    await expect(writer.swap(buy)).rejects.toThrow(OrderTooSmall);
    await expect(writer.swap(sell)).rejects.toThrow(OrderTooSmall);
    await expect(writer.signSwap(buy, 0)).rejects.toThrow(OrderTooSmall);
    expect(request).not.toHaveBeenCalled();
    // The minimums themselves are accepted.
    expect(() => validateSwap({ chain: 'base', side: 'buy', amountIn: 100_000n }, 0)).not.toThrow();
    expect(() => validateSwap({ chain: 'base', side: 'sell', amountIn: 10n ** 14n }, 0)).not.toThrow();
  });

  it('swap_rejectsBadDeadline', async () => {
    const { writer, request, nowSec } = offlineWriter();
    for (const deadline of [nowSec, nowSec + 3601]) {
      await expect(writer.swap({ chain: 'base', side: 'buy', amountIn: 100_000n, deadline })).rejects.toThrow(BadDeadline);
      expect(() => validateSwap({ chain: 'base', side: 'buy', amountIn: 100_000n, deadline }, nowSec)).toThrow(BadDeadline);
    }
    expect(request).not.toHaveBeenCalled();
    for (const deadline of [0, nowSec + 3600]) {
      expect(() => validateSwap({ chain: 'base', side: 'buy', amountIn: 100_000n, deadline }, nowSec)).not.toThrow();
      // A valid order gets past validation and reaches the transport.
      await expect(writer.swap({ chain: 'base', side: 'buy', amountIn: 100_000n, deadline })).rejects.toThrow(/no network/);
    }
    expect(request).toHaveBeenCalled();
  });
});
