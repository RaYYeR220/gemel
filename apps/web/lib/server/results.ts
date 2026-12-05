import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The committed result files the app can serve, by the name in `/api/results/[name]`. */
export const RESULT_NAMES = ['latency', 'replay', 'real-gap', 'control-slice', 'omni-ab', 'safety', 'moves'] as const;
export type ResultName = (typeof RESULT_NAMES)[number];

export const isResultName = (s: string): s is ResultName => (RESULT_NAMES as readonly string[]).includes(s);

export const resultsDir = (cwd = process.cwd()): string => join(cwd, 'data', 'results');

/** The result's JSON text, or undefined while it has not been measured (its file is not synced yet). */
export function readResult(name: ResultName, dir = resultsDir()): string | undefined {
  const file = join(dir, `${name}.json`);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}
