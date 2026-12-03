import { describe, expect, it } from 'vitest';
import { getAbiItem, keccak256, toBytes, toEventSelector } from 'viem';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CALLBACK_PROXY,
  CCTP_DOMAIN,
  CHAINS,
  CRON1_TOPIC0,
  CRON_EMITTER,
  LASNA_EXPLORER,
  LASNA_RPC,
  MESSAGE_TRANSMITTER_V2,
  MINT_AND_WITHDRAW_TOPIC0,
  TOKEN_MESSENGER_V2,
  CHAIN_INDEX,
  GemelNotDeployed,
  explorerTx,
  gemelClearingAbi,
  gemelHookAbi,
  loadControl,
  loadDeployment,
  parseDeployment,
} from '../src/index.ts';

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/deployment.json', import.meta.url)), 'utf8'));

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

  it('deployments_loader_failsFast', () => {
    expect(() => loadDeployment('ab7', { main: fixture })).toThrow(GemelNotDeployed);
    expect(() => loadControl({ main: fixture })).toThrow(GemelNotDeployed);
    expect(loadDeployment('main', { main: fixture }).instance).toBe('main');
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

describe('recon constants', () => {
  it('constants_matchRecon', () => {
    expect(CALLBACK_PROXY.base).toBe('0x476F44b11F5C942c58f4c8E3d0300E5710743585');
    expect(CALLBACK_PROXY.unichain).toBe('0x775c9B990ADe401060B78D0e98684eEf8d2466C1');
    expect(TOKEN_MESSENGER_V2).toBe('0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA');
    expect(MESSAGE_TRANSMITTER_V2).toBe('0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275');
    expect(CCTP_DOMAIN).toEqual({ base: 6, unichain: 10 });
    expect(CRON_EMITTER).toBe('0x0000000000000000000000000000000000fffFfF');
    expect(CRON1_TOPIC0).toBe('0xf02d6ea5c22a71cffe930a4523fcb4f129be6c804db50e4202fb4e0b07ccb514');
    expect(LASNA_RPC).toBe('https://lasna-rpc.rnk.dev/');
    expect(LASNA_EXPLORER).toBe('https://lasna.reactscan.net');
  });

  it('mintAndWithdrawTopic_matchesSignature', () => {
    expect(MINT_AND_WITHDRAW_TOPIC0).toBe(keccak256(toBytes('MintAndWithdraw(address,uint256,address,uint256)')));
  });

  it('parseDeployment_acceptsOptionalOperations', () => {
    const withOps = structuredClone(fixture);
    withOps.lasna.operations = '0x7777777777777777777777777777777777777777';
    expect(parseDeployment('main', withOps).lasna.operations).toBe('0x7777777777777777777777777777777777777777');
    expect(parseDeployment('main', fixture).lasna.operations).toBeUndefined();
  });
});
