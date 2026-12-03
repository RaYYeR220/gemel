// The committed result files, read and validated. A file that is absent is `undefined`; one that is present but
// does not match its schema throws, so a stale or hand-edited file never reaches a document.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { LatencyResult, OmniAbResult, RealGapResult } from '@gemel/sdk';

const Cost = z.object({ mean: z.number() });
const Lp = z.object({ gemelPnlVsHoldBps: z.number(), controlPnlVsHoldBps: z.number() });

/** The fields of results/replay.json the docs quote. The replay's own schema validates the whole file where it is produced. */
export const ReplayView = z
  .object({
    schema: z.literal('gemel.replay/1'),
    generatedAt: z.string(),
    gitSha: z.string(),
    window: z.object({ fromSec: z.number().int(), toSec: z.number().int() }),
    depth: z.object({ label: z.string() }),
    costVsOwnMidBps: z.object({ gemel: Cost, control: Cost }),
    lp: Lp,
    cow: z.object({ matchedVolumeShare: z.number() }),
    scenarios: z.array(
      z.object({
        depth: z.string(),
        feePips: z.number().int(),
        control: z.object({ split: z.string() }),
        costVsOwnMidBps: z.object({ gemel: Cost, control: Cost }),
      }),
    ),
  })
  .passthrough();
export type ReplayView = z.infer<typeof ReplayView>;

/** Results whose producers are still landing: only the envelope is checked here. */
export const OpaqueResult = z.object({ schema: z.string(), generatedAt: z.string(), gitSha: z.string() }).passthrough();
export type OpaqueResult = z.infer<typeof OpaqueResult>;

export interface Results {
  latency?: LatencyResult;
  replay?: ReplayView;
  realGap?: RealGapResult;
  omniAb?: OmniAbResult;
  controlSlice?: OpaqueResult;
  safety?: OpaqueResult;
  moves?: OpaqueResult;
}

export const RESULT_FILES = {
  latency: 'results/latency.json',
  replay: 'results/replay.json',
  realGap: 'results/real-gap.json',
  omniAb: 'results/omni-ab.json',
  controlSlice: 'results/control-slice.json',
  safety: 'results/safety.json',
  moves: 'results/moves.json',
} as const;

const SCHEMAS = {
  latency: LatencyResult,
  replay: ReplayView,
  realGap: RealGapResult,
  omniAb: OmniAbResult,
  controlSlice: OpaqueResult,
  safety: OpaqueResult,
  moves: OpaqueResult,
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
