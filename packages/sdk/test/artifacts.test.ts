import { describe, expect, it } from 'vitest';
import { getAbiItem, keccak256, toBytes, toEventSelector } from 'viem';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CHAINS,
  CHAIN_INDEX,
  GemelNotDeployed,
  explorerTx,
  gemelClearingAbi,
  gemelHookAbi,
  loadControl,
  loadDeployment,
  parseDeployment,
} from '../src/index.ts';

const names = (abi: readonly { type: string; name?: string }[], type: string) =>
  new Set(abi.filter((i) => i.type === type).map((i) => i.name));

describe('generated abis', () => {
  it('abi_hasEventsOfRecord', () => {
    const hook = names(gemelHookAbi, 'event');
    for (const e of ['OrderPlaced', 'OrderReclaimed', 'SettlementApplied', 'FillSkipped', 'LiquidityDeposited', 'WithdrawRequested', 'LpPaid', 'LpPayFailed', 'TeleportedOut', 'TeleportedIn', 'TeleportFailed', 'UsdcBridgedOut', 'UsdcAbsorbed', 'BridgeFailed'])
      expect(hook.has(e), e).toBe(true);
    const rc = names(gemelClearingAbi, 'event');
    for (const e of ['OrderSeen', 'BatchCleared', 'CallbackSent', 'CallbackStuck', 'InventoryMove', 'SharesMinted', 'SharesBurned', 'WithdrawRejected', 'ClearFailed', 'OrderStuck'])
      expect(rc.has(e), e).toBe(true);
    const fns = names(gemelClearingAbi, 'function');
    for (const f of ['orderOf', 'settledOut', 'reserves', 'custodyOf', 'deficitOf', 'sharesOf', 'totalShares', 'lastSettleId', 'settlementOf', 'outboxLive', 'openCount', 'restingCount', 'cronActive', 'batchId', 'batchBlocks', 'paused', 'engine'])
      expect(fns.has(f), f).toBe(true);
  });

  it('topic0_matchesSolidity', () => {
    expect(toEventSelector(getAbiItem({ abi: gemelHookAbi, name: 'OrderPlaced' }))).toBe(
      keccak256(toBytes('OrderPlaced(uint64,address,bool,uint128,uint128,uint40,uint40)')),
    );
    expect(toEventSelector(getAbiItem({ abi: gemelClearingAbi, name: 'BatchCleared' }))).toBe(
      keccak256(toBytes('BatchCleared(uint64,uint256,uint128,uint128,int256,int256,uint16,uint16)')),
    );
  });
});

describe('chains', () => {
  it('chains_constants', () => {
    expect(CHAINS.base.id).toBe(84532);
    expect(CHAINS.unichain.id).toBe(1301);
    expect(CHAINS.lasna.id).toBe(5318007);
    expect(explorerTx('lasna', '0xab')).toBe('https://lasna.reactscan.net/tx/0xab');
  });
});

describe('deployments', () => {
  const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/deployment.json', import.meta.url)), 'utf8'));

  it('deployments_loader_failsFast', () => {
    expect(() => loadDeployment('ab7')).toThrow(GemelNotDeployed);
    expect(() => loadControl()).toThrow(GemelNotDeployed);
    const d = parseDeployment('main', fixture);
    expect(typeof d.lasna.deployBlock).toBe('bigint');
    expect(typeof d.chains.unichain.deployBlock).toBe('bigint');
    expect(CHAIN_INDEX.unichain).toBe(1);
  });

  it('parseDeployment_rejectsBadAddress', () => {
    const bad = structuredClone(fixture);
    bad.chains.base.hook = '0x12';
    expect(() => parseDeployment('main', bad)).toThrow();
  });
});
