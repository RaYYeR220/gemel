export interface Anchor { block: number; tsMs: number }

/** Linear block-to-time map (ms) for a chain with a fixed block time. Throws when the anchors disagree with the stated block time. */
export function makeBlockTs(a: Anchor, b: Anchor, blockTimeMs: number): (block: number) => number {
  const dBlocks = b.block - a.block;
  const dTs = b.tsMs - a.tsMs;
  if (dBlocks <= 0) throw new Error('blockTs: anchors must be ascending');
  if (dTs !== blockTimeMs * dBlocks) {
    throw new Error(`blockTs: not linear (dTsMs ${dTs} != ${blockTimeMs} x dBlocks ${dBlocks})`);
  }
  return (block) => a.tsMs + (block - a.block) * blockTimeMs;
}

/** Block number nearest to `tsMs` on a fixed-block-time chain, given one anchor. */
export function blockAtTs(anchor: Anchor, tsMs: number, blockTimeMs: number): number {
  return anchor.block + Math.round((tsMs - anchor.tsMs) / blockTimeMs);
}
