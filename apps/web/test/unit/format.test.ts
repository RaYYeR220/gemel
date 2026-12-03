import { Q96 } from '@gemel/sdk';
import { describe, expect, it } from 'vitest';
import type { BatchDTO } from '@/lib/dto';
import { formatMs, formatPriceX96, formatUnits18, formatUnits6, shortHex, splitVolume } from '@/lib/format';

const batch = (over: Partial<BatchDTO>): BatchDTO => ({
  batchId: '1',
  lasnaBlock: '1',
  lasnaTx: '0x00',
  priceX96: (Q96 * 1656_000_000n / 10n ** 18n).toString(),
  buyQuoteIn: '0',
  sellBaseIn: '0',
  ammBaseDelta: '0',
  ammQuoteDelta: '0',
  filled: 0,
  waiting: 0,
  settles: [],
  orders: [],
  ...over,
});

describe('formatPriceX96', () => {
  it('formatPriceX96_value', () => {
    expect(formatPriceX96((Q96 * 1656_000_000n) / 10n ** 18n)).toBe('1,656.00');
    expect(formatPriceX96(((Q96 * 1656_000_000n) / 10n ** 18n).toString())).toBe('1,656.00');
  });

  it('rounds to the cent and groups thousands', () => {
    expect(formatPriceX96((Q96 * 1_234_567_890n) / 10n ** 18n)).toBe('1,234.57');
    expect(formatPriceX96(0n)).toBe('0.00');
  });
});

describe('formatMs', () => {
  it('formatMs_cases', () => {
    expect(formatMs(840)).toBe('840 ms');
    expect(formatMs(1243)).toBe('1.24 s');
    expect(formatMs(0)).toBe('0 ms');
    expect(formatMs(3000)).toBe('3.00 s');
  });
});

describe('formatUnits', () => {
  it('keeps four significant digits below one and two decimals above', () => {
    expect(formatUnits6(200_000n)).toBe('0.20');
    expect(formatUnits6(3_644n)).toBe('0.003644');
    expect(formatUnits6(10_545_092n)).toBe('10.55');
    expect(formatUnits6(1_234_567_890_000n)).toBe('1,234,567.89');
    expect(formatUnits18(120_000_000_000_000n)).toBe('0.00012');
    expect(formatUnits18(5_988_591_270_966_823n)).toBe('0.005989');
    expect(formatUnits18('2000000000000000000')).toBe('2.00');
    expect(formatUnits18(0n)).toBe('0');
    expect(formatUnits6(-154_908n)).toBe('-0.1549');
  });
});

describe('splitVolume', () => {
  it('splitVolume_netBuy', () => {
    // Buyers bring 0.2 USDC, sellers 0.00012 gETH; the curve sells the residual gETH for 3,644 raw USDC.
    const b = batch({ buyQuoteIn: '200000', sellBaseIn: '120000000000000', ammBaseDelta: '-2226480707159', ammQuoteDelta: '3644' });
    expect(splitVolume(b)).toEqual({ ammQuote: 3644n, nettedQuote: 196356n });
  });

  it('splitVolume_netSell', () => {
    const priceX96 = '129718040687112541431';
    const b = batch({ priceX96, buyQuoteIn: '500000', sellBaseIn: '400000000000000', ammBaseDelta: '94613940764927', ammQuoteDelta: '-154908' });
    const { ammQuote, nettedQuote } = splitVolume(b);
    expect(ammQuote).toBe(154908n);
    expect(nettedQuote).toBe(((400000000000000n - 94613940764927n) * BigInt(priceX96)) / Q96);
  });

  it('splitVolume_cow', () => {
    const b = batch({ buyQuoteIn: '331200', sellBaseIn: '200000000000000' });
    expect(splitVolume(b)).toEqual({ ammQuote: 0n, nettedQuote: 331200n });
  });
});

describe('shortHex', () => {
  it('keeps the head and tail of a hash', () => {
    expect(shortHex('0xe0bd9cb6ec08368954c7f084269230bc13a5541195238afcc561182482ae220d')).toBe('0xe0bd…220d');
    expect(shortHex('0x1234')).toBe('0x1234');
  });
});
