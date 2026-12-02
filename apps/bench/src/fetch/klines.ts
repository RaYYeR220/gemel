/** "1656.11000000" to 165611000000 (integer, price x 1e8) without float error. */
export function toE8(s: string): number {
  const [i, f = ''] = s.split('.');
  return Number(i + (f + '00000000').slice(0, 8));
}

/** Binance kline rows to [openTimeSec, closeE8]. */
export function parseKlines(rows: unknown[][]): [number, number][] {
  return rows.map((r) => [Math.floor(Number(r[0]) / 1000), toE8(String(r[4]))]);
}
