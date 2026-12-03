/**
 * `pnpm render [--strict]`: writes every measured number into the docs from the committed results files.
 *
 * Blocks sit between markers in README.md, JUDGES.md, CLAIMS.md, PROOF.md, MOCKS.md, CHALLENGE_CHECKLIST.md and docs/*.md:
 *   <!-- gemel:tagline --> ...rendered... <!-- /gemel:tagline -->
 * A block whose input is missing renders `_not measured yet_`; with --strict that is an error. An unknown block name
 * is always an error. docs/latency.md is generated whole from results/latency.json.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderLatencyDoc } from '../latency/render.ts';
import { BLOCKS, NOT_MEASURED, loadDeployments, maxGapTradeChainOf, type Ctx } from './blocks.ts';
import { loadResults } from './inputs.ts';

export const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const TOP_LEVEL = ['README.md', 'JUDGES.md', 'CLAIMS.md', 'PROOF.md', 'MOCKS.md', 'CHALLENGE_CHECKLIST.md'];
const MARKER = /<!-- gemel:([A-Za-z0-9-]+) -->([\s\S]*?)<!-- \/gemel:\1 -->/g;
const OPEN_ONLY = /<!-- gemel:([A-Za-z0-9-]+) -->/g;
const CLOSE_ONLY = /<!-- \/gemel:([A-Za-z0-9-]+) -->/g;

export interface RenderOptions {
  strict: boolean;
  /** Repository root; defaults to this checkout. */
  root?: string;
}
export interface RenderOutcome {
  changed: string[];
  /** Blocks (by name) that rendered `_not measured yet_`. */
  missing: string[];
}

function docFiles(root: string): string[] {
  const docs = existsSync(join(root, 'docs')) ? readdirSync(join(root, 'docs')).filter((f) => f.endsWith('.md')).sort().map((f) => `docs/${f}`) : [];
  return [...TOP_LEVEL, ...docs].filter((f) => existsSync(join(root, f)));
}

/** Replaces every marked block in `text`; throws on an unknown or unclosed block. */
export function renderText(text: string, ctx: Ctx, file: string, missing: Set<string>): string {
  const opened = [...text.matchAll(OPEN_ONLY)].length;
  const closers = [...text.matchAll(CLOSE_ONLY)].length;
  const matched = [...text.matchAll(MARKER)].length;
  if (closers > matched) throw new Error(`${file}: a gemel block is closed but not opened (or the names differ)`);
  if (opened !== matched) throw new Error(`${file}: a gemel block is opened but not closed (opened ${opened}, closed ${matched})`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text.replace(MARKER, (_all, name: string) => {
    const block = BLOCKS[name];
    if (!block) throw new Error(`${file}: unknown block "${name}"; known: ${Object.keys(BLOCKS).join(', ')}`);
    const body = (block(ctx) ?? (missing.add(name), NOT_MEASURED)).replace(/\r?\n/g, eol);
    return `<!-- gemel:${name} -->${eol}${body}${eol}<!-- /gemel:${name} -->`;
  });
}

export async function render(opts: RenderOptions): Promise<RenderOutcome> {
  const root = opts.root ?? REPO_ROOT;
  const results = loadResults(root);
  const ctx: Ctx = { results, deployments: loadDeployments(root), maxGapTradeChain: maxGapTradeChainOf(root, results.realGap) };
  const missing = new Set<string>();
  const writes = new Map<string, string>();

  for (const file of docFiles(root)) {
    const before = readFileSync(join(root, file), 'utf8');
    const after = renderText(before, ctx, file, missing);
    if (after !== before) writes.set(file, after);
  }
  if (ctx.results.latency) {
    const doc = renderLatencyDoc(ctx.results.latency, { resultPath: 'results/latency.json', script: 'apps/bench/src/latency/cli.ts' });
    const path = join(root, 'docs/latency.md');
    if (!existsSync(path) || readFileSync(path, 'utf8') !== doc) writes.set('docs/latency.md', doc);
  } else {
    missing.add('docs/latency.md');
  }

  if (opts.strict && missing.size) throw new Error(`--strict: not measured yet: ${[...missing].join(', ')}`);
  for (const [file, text] of writes) writeFileSync(join(root, file), text);
  return { changed: [...writes.keys()].sort(), missing: [...missing].sort() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  render({ strict: process.argv.includes('--strict') })
    .then(({ changed, missing }) => {
      console.log(changed.length ? `rendered: ${changed.join(', ')}` : 'rendered: nothing changed');
      if (missing.length) console.log(`not measured yet: ${missing.join(', ')}`);
    })
    .catch((e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    });
}
