import { describe, expect, it, vi } from 'vitest';
import { Q96, type BatchView, type Gemel, type GemelStatus, type OrderTrace } from '../src/index.ts';
import { run } from '../src/cli/index.ts';
import { parseAmount } from '../src/cli/format.ts';
import { batchLine } from '../src/cli/commands/watch.ts';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const priceX96 = (usdcPerGeth: number) => (BigInt(Math.round(usdcPerGeth * 100)) * Q96) / 10n ** 14n;

function harness(gemel: Partial<Gemel> = {}, env: Record<string, string> = {}) {
  const lines: string[] = [];
  const g = gemel as Gemel;
  return { lines, g, go: (argv: string[]) => run(argv, { gemel: g, env, out: (s) => lines.push(s), sleep: async () => {}, now: () => 1_800_000_000_000 }) };
}

describe('cli', () => {
  it('parseAmount_sideDecimals', () => {
    expect(parseAmount('buy', '0.2')).toBe(200000n);
    expect(parseAmount('sell', '0.00012')).toBe(120000000000000n);
  });

  it('swap_requiresKeyEnv', async () => {
    const swap = vi.fn();
    const ensureApprovals = vi.fn();
    const h = harness({ swap, ensureApprovals });
    expect(await h.go(['swap', 'buy', '0.2', '--chain', 'base'])).toBe(2);
    expect(h.lines.join('\n')).toContain('set GEMEL_TRADER_KEY to sign');
    expect(swap).not.toHaveBeenCalled();
    expect(ensureApprovals).not.toHaveBeenCalled();
  });

  it('swap_rejectsBelowMinimum', async () => {
    const swap = vi.fn();
    const h = harness({ swap }, { GEMEL_TRADER_KEY: KEY });
    expect(await h.go(['swap', 'buy', '0.05', '--chain', 'base'])).toBe(1);
    expect(h.lines.join('\n')).toContain('0.1 USDC');
    expect(swap).not.toHaveBeenCalled();
  });

  it('swap_placesAndWaits_neverPrintsKey', async () => {
    const trace = {
      chain: 'base', orderId: 7n, isBuy: true, amountIn: 200000n, originTx: '0x01', outcome: 'filled', amountOut: 120000000000000n,
      latencyMs: 2400, resolutionMs: 200, skips: 0, settle: { settleId: 1n, tx: '0xabc', block: 1n, tsMs: 1 },
    } as unknown as OrderTrace;
    const swap = vi.fn(async () => ({ chain: 'base', orderId: 7n, txHash: '0xdef' }));
    const h = harness(
      { swap: swap as never, ensureApprovals: async () => [], watchFill: async () => trace },
      { GEMEL_TRADER_KEY: KEY },
    );
    expect(await h.go(['swap', 'buy', '0.2', '--chain', 'base', '--min-out', '0.0001'])).toBe(0);
    expect(swap).toHaveBeenCalledWith(expect.objectContaining({ side: 'buy', chain: 'base', amountIn: 200000n, minOut: 100000000000000n }));
    const text = h.lines.join('\n');
    expect(text).toContain('order     #7 on base');
    expect(text).toContain('https://sepolia.basescan.org/tx/0xdef');
    expect(text).toContain('outcome   filled');
    expect(text).toContain('0.00012 gETH');
    expect(text).toContain('2.4 s');
    expect(text).toContain('https://sepolia.basescan.org/tx/0xabc');
    expect(text).not.toContain(KEY.slice(2));
  });

  it('swap_noWait_returnsAfterPlacing', async () => {
    const watchFill = vi.fn();
    const h = harness(
      { swap: (async () => ({ chain: 'unichain', orderId: 3n, txHash: '0xaa' })) as never, ensureApprovals: async () => [], watchFill },
      { GEMEL_TRADER_KEY: KEY },
    );
    expect(await h.go(['swap', 'sell', '0.00012', '--chain', 'unichain', '--no-wait'])).toBe(0);
    expect(watchFill).not.toHaveBeenCalled();
  });

  it('status_jsonShape', async () => {
    const chainStatus = { lastPriceX96: priceX96(1656), lastBatchId: 4n, custody: { base: 1n, quote: 2n }, owed: { base: 0n, quote: 0n }, mirror: { free: { base: 0n, quote: 0n }, deficit: { base: 0n, quote: 0n } }, proxyDebt: 0n, hookEth: 5n };
    const status = {
      reserves: { base: 10n ** 18n, quote: 1_656_000_000n },
      midPriceX96: priceX96(1656),
      rc: { address: '0x1', batchId: 4n, batchBlocks: 1, paused: false, openCount: 0n, restingCount: 0n, cronActive: true, outboxLive: 0n, balance: 10n ** 18n, debt: 0n },
      chains: { base: chainStatus, unichain: chainStatus },
    } as unknown as GemelStatus;
    const h = harness({ status: async () => status });
    expect(await h.go(['status', '--json'])).toBe(0);
    const j = JSON.parse(h.lines.join('\n'));
    expect(j.reserves.quote).toBe('1656000000');
    expect(j.rc).toBeDefined();
    expect(j.chains.base.lastBatchId).toBe('4');
    expect(j.chains.unichain).toBeDefined();
    const h2 = harness({ status: async () => status });
    expect(await h2.go(['status'])).toBe(0);
    expect(h2.lines.join('\n')).toContain('1,656.00');
  });

  it('watch_formatsLine', () => {
    const ord = (chain: 'base' | 'unichain') => ({ chain }) as OrderTrace;
    const b = {
      batchId: 12n, priceX96: priceX96(1656), buyQuoteIn: 400_000n, sellBaseIn: 120_000_000_000_000n, ammBaseDelta: 0n, ammQuoteDelta: -50_000n,
      filled: 3, waiting: 0, settles: [], orders: [ord('base'), ord('base'), ord('unichain')],
    } as unknown as BatchView;
    // sell side is worth 0.198719 USDC (price helper truncates) at 1,656; netted is the smaller side.
    expect(batchLine(b)).toBe('#12  1,656.00  base 2 · unichain 1  netted 0.198719  amm 0.05  filled 3');
  });

  it('watch_followsNewBatches', async () => {
    const mk = (id: bigint) => ({ batchId: id, priceX96: priceX96(1656), buyQuoteIn: 0n, sellBaseIn: 0n, ammBaseDelta: 0n, ammQuoteDelta: 0n, filled: 0, waiting: 0, settles: [], orders: [{ chain: 'base' }] }) as unknown as BatchView;
    const seq = [[mk(5n), mk(4n)], [mk(6n), mk(5n)]];
    const recentBatches = vi.fn(async () => seq.shift() ?? []);
    const h = harness({ recentBatches });
    expect(await h.go(['watch', '--count', '3'])).toBe(0);
    expect(h.lines.map((l) => l.split('  ')[0])).toEqual(['#4', '#5', '#6']);
  });

  it('quote_printsPrice', async () => {
    const quote = vi.fn(async () => ({ priceX96: priceX96(1656), midPriceX96: priceX96(1656), amountOut: 120_000_000_000_000n, filled: true, mode: 'cow', impactBps: 3, belowMinimum: false }));
    const h = harness({ quote: quote as never });
    expect(await h.go(['quote', 'buy', '0.2'])).toBe(0);
    expect(h.lines.join('\n')).toContain('1,656.00 USDC/gETH');
    expect(h.lines.join('\n')).toContain('0.00012 gETH');
    expect(quote).toHaveBeenCalledWith({ side: 'buy', amountIn: 200000n });
  });

  it('lp_and_reclaim_requireKey_thenSend', async () => {
    const deposit = vi.fn(async () => '0xd1' as const);
    const requestWithdraw = vi.fn(async () => '0xw1' as const);
    const reclaim = vi.fn(async () => '0xr1' as const);
    const none = harness({ deposit });
    expect(await none.go(['lp', 'deposit', '--chain', 'base', '--base', '0.01', '--quote', '5'])).toBe(2);
    expect(deposit).not.toHaveBeenCalled();
    const h = harness({ deposit, requestWithdraw, reclaim, lpShares: async () => ({ shares: 1000n, totalShares: 4000n, reserves: { base: 4n * 10n ** 18n, quote: 8_000_000n } }) }, { GEMEL_TRADER_KEY: KEY });
    expect(await h.go(['lp', 'deposit', '--chain', 'base', '--base', '0.01', '--quote', '5'])).toBe(0);
    expect(deposit).toHaveBeenCalledWith('base', 10n ** 16n, 5_000_000n);
    expect(await h.go(['reclaim', '--chain', 'base', '9'])).toBe(0);
    expect(reclaim).toHaveBeenCalledWith('base', 9n);
  });

  it('lpWithdraw_sharesAreRawAndChecked', async () => {
    const requestWithdraw = vi.fn(async () => '0xw1' as const);
    const lpShares = async () => ({ shares: 1000n, totalShares: 4000n, reserves: { base: 4n * 10n ** 18n, quote: 8_000_000n } });
    const h = harness({ requestWithdraw, lpShares }, { GEMEL_TRADER_KEY: KEY });
    expect(await h.go(['lp', 'withdraw', '--chain', 'unichain', '--shares', '300', '--min-quote', '2'])).toBe(0);
    expect(requestWithdraw).toHaveBeenLastCalledWith('unichain', 300n, 0n, 2_000_000n);
    expect(await h.go(['lp', 'withdraw', '--chain', 'base', '--percent', '25'])).toBe(0);
    expect(requestWithdraw).toHaveBeenLastCalledWith('base', 250n, 0n, 0n);
    expect(await h.go(['lp', 'withdraw', '--chain', 'base', '--all'])).toBe(0);
    expect(requestWithdraw).toHaveBeenLastCalledWith('base', 1000n, 0n, 0n);
    const calls = requestWithdraw.mock.calls.length;
    for (const bad of [['--shares', '1001'], ['--shares', '0'], ['--percent', '0'], ['--percent', '101'], ['--all', '--percent', '5'], []]) {
      expect(await h.go(['lp', 'withdraw', '--chain', 'base', ...bad])).toBe(1);
    }
    expect(requestWithdraw.mock.calls.length).toBe(calls);
    const empty = harness({ requestWithdraw, lpShares: async () => ({ shares: 0n, totalShares: 4000n, reserves: { base: 0n, quote: 0n } }) }, { GEMEL_TRADER_KEY: KEY });
    expect(await empty.go(['lp', 'withdraw', '--chain', 'base', '--all'])).toBe(1);
  });

  it('lpShares_printsFractionAndValue', async () => {
    const lpShares = vi.fn(async () => ({ shares: 1000n, totalShares: 4000n, reserves: { base: 4n * 10n ** 18n, quote: 8_000_000n } }));
    const h = harness({ lpShares }, {});
    expect(await h.go(['lp', 'shares'])).toBe(1);
    expect(await h.go(['lp', 'shares', '--address', '0x00000000000000000000000000000000000000aa'])).toBe(0);
    const text = h.lines.join('\n');
    expect(text).toContain('1000 of 4000');
    expect(text).toContain('25.0000%');
    expect(text).toContain('1 gETH + 2 USDC');
  });

  it('swap_incompleteTraceHasNoLatency', async () => {
    const trace = { chain: 'base', orderId: 7n, isBuy: true, amountIn: 200000n, originTx: '0x01', outcome: 'filled', amountOut: 1n, latencyMs: 2400, incomplete: true, resolutionMs: 200, skips: 0 } as unknown as OrderTrace;
    const h = harness({ swap: (async () => ({ chain: 'base', orderId: 7n, txHash: '0xdef' })) as never, ensureApprovals: async () => [], watchFill: async () => trace }, { GEMEL_TRADER_KEY: KEY });
    await h.go(['swap', 'buy', '0.2', '--chain', 'base']);
    const text = h.lines.join('\n');
    expect(text).toContain('(trace incomplete)');
    expect(text).not.toContain('latency');
    const t = harness({ traceOrder: async () => trace });
    await t.go(['trace', '--chain', 'base', '7']);
    expect(t.lines.join('\n')).not.toContain('latency');
  });

  it('watch_rejectsFastPoll', async () => {
    expect(await harness({}).go(['watch', '--poll', '100'])).toBe(1);
  });
});
