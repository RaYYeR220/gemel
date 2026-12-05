// The committed result files, read and validated. A file that is absent is `undefined`; one that is present but
// does not match its schema throws, so a stale or hand-edited file never reaches a document.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ControlSliceResult, GasResult, LatencyResult, LpResult, MovesResult, OmniAbResult, RealGapResult, ReplayResult, SafetyResult } from '@gemel/sdk';

/** Results whose producers are still landing: only the envelope is checked here. */
export const OpaqueResult = z.object({ schema: z.string(), generatedAt: z.string(), gitSha: z.string() }).passthrough();
export type OpaqueResult = z.infer<typeof OpaqueResult>;

export interface Results {
  latency?: LatencyResult;
  replay?: ReplayResult;
  realGap?: RealGapResult;
  omniAb?: OmniAbResult;
  controlSlice?: ControlSliceResult;
  safety?: SafetyResult;
  moves?: MovesResult;
  lp?: LpResult;
  gas?: GasResult;
}

export const RESULT_FILES = {
  latency: 'results/latency.json',
  replay: 'results/replay.json',
  realGap: 'results/real-gap.json',
  omniAb: 'results/omni-ab.json',
  controlSlice: 'results/control-slice.json',
  safety: 'results/safety.json',
  moves: 'results/moves.json',
  lp: 'results/lp.json',
  gas: 'results/gas.json',
} as const;

const SCHEMAS = {
  latency: LatencyResult,
  replay: ReplayResult,
  realGap: RealGapResult,
  omniAb: OmniAbResult,
  controlSlice: ControlSliceResult,
  safety: SafetyResult,
  moves: MovesResult,
  lp: LpResult,
  gas: GasResult,
} as const;

export function loadResults(root: string): Results {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(RESULT_FILES) as (keyof typeof RESULT_FILES)[]) {
    const path = join(root, RESULT_FILES[key]);
    if (!existsSync(path)) continue;
    const parsed = (SCHEMAS[key] as z.ZodTypeAny).safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (!parsed.success) throw new Error(`${RESULT_FILES[key]} does not match its schema: ${parsed.error.issues[0]?.path.join('.')}: ${parsed.error.issues[0]?.message}`);
    out[key] = parsed.data;
  }
  return out as Results;
}
