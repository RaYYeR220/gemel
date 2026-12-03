import { pathToFileURL } from 'node:url';
import { createGemel } from '../index.ts';
import type { Gemel } from '../index.ts';
import { CliError, jsonSafe, type Ctx } from './format.ts';
import { lpCommand } from './commands/lp.ts';
import { quoteCommand } from './commands/quote.ts';
import { reclaimCommand } from './commands/reclaim.ts';
import { statusCommand } from './commands/status.ts';
import { swapCommand } from './commands/swap.ts';
import { traceCommand, watchCommand } from './commands/watch.ts';

const USAGE = `gemel: one pool on two chains, one price every second

  gemel quote <buy|sell> <amount> [--instance main|ab7]
  gemel swap <buy|sell> <amount> --chain base|unichain [--min-out <x>] [--limit-ttl <sec>] [--recipient <addr>] [--no-wait]
  gemel lp deposit --chain <c> [--base <gETH>] [--quote <USDC>]
  gemel lp withdraw --chain <c> --all | --percent <1-100> | --shares <raw> [--min-base <x>] [--min-quote <x>]
  gemel lp shares [--address <0x...>]
  gemel reclaim --chain <c> <orderId>
  gemel trace --chain <c> <orderId>
  gemel status [--json]
  gemel watch [--chain <c>] [--count <n>] [--poll <ms>]

Reads (quote, status, watch, trace, lp shares) need no key. Writes sign with GEMEL_TRADER_KEY.
RPC: GEMEL_RPC_<BASE|UNICHAIN|LASNA> for reads, GEMEL_RPC_<BASE|UNICHAIN>_SEND for sends.`;

const COMMANDS: Record<string, (argv: string[], ctx: Ctx) => Promise<number>> = {
  quote: quoteCommand,
  swap: swapCommand,
  lp: lpCommand,
  reclaim: reclaimCommand,
  status: statusCommand,
  watch: watchCommand,
  trace: traceCommand,
};

export interface RunDeps {
  /** A client in place of the real one (tests). */
  gemel?: Gemel;
  env?: Record<string, string | undefined>;
  out?: (s: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Runs one CLI invocation and returns its exit code: 0 ok, 1 failed, 2 a missing or bad key. */
export async function run(argv: string[], deps: RunDeps = {}): Promise<number> {
  const out = deps.out ?? ((s: string) => console.log(s));
  const [name, ...rest] = argv;
  if (!name || name === '--help' || name === '-h' || name === 'help') {
    out(USAGE);
    return name ? 0 : 1;
  }
  const command = COMMANDS[name];
  if (!command) {
    out(`unknown command "${name}"\n\n${USAGE}`);
    return 1;
  }
  const ctx: Ctx = {
    env: deps.env ?? process.env,
    out,
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    gemel: (instance, account) => deps.gemel ?? createGemel({ instance, account }),
  };
  try {
    return await command(rest, ctx);
  } catch (e) {
    if (e instanceof CliError) {
      out(`error: ${e.message}`);
      return e.code;
    }
    out(`error: ${e instanceof Error ? e.message : jsonSafe(e)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
