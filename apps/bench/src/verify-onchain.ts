/**
 * `pnpm verify:onchain [--instance main|ab7] [--json] [--timeout seconds]`: a zero-key check that Gemel settles on-chain. It reads the
 * committed deployment, asks public RPCs only, and confirms in seconds that the contracts exist, that each hook takes
 * callbacks from this clearing contract alone, that the latest batch's one price re-derives from its orders and the
 * pool's reserves, that every fill equals the pricing formula at that price, that both chains read one price, and
 * that nothing is owed. A check that cannot be run says why and is `skipped`; it never passes by guess.
 */
import { pathToFileURL } from 'node:url';
import {
  createPublicClient,
  http,
  toEventSelector,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
  type Transport,
} from 'viem';
import {
  CALLBACK_PROXY,
  CHAINS,
  CHAIN_INDEX,
  FEE_PIPS,
  GemelNotDeployed,
  POOL_MANAGER,
  REACTIVE_SYSTEM,
  batchView,
  clear,
  createGemel,
  gemelClearingAbi,
  gemelHookAbi,
  gemelTokenAbi,
  loadControl,
  payableAbi,
  priceFromTotals,
  readRpcUrl,
  scanBackward,
  type BatchView,
  type ChainKey,
  type ControlDeployment,
  type Deployment,
  type Gemel,
  type Instance,
  type MathOrder,
  type ReadContext,
} from '@gemel/sdk';

export interface Check {
  name: string;
  status: 'ok' | 'fail' | 'skipped';
  detail: string;
  links: string[];
}

type Net = ChainKey | 'lasna';
const NETS: readonly Net[] = ['lasna', 'base', 'unichain'];
const EXPLORER: Record<Net, string> = {
  lasna: 'https://lasna.reactscan.net',
  base: 'https://sepolia.basescan.org',
  unichain: 'https://sepolia.uniscan.xyz',
};
const addressLink = (net: Net, a: string) => `${EXPLORER[net]}/address/${a}`;
const txLink = (net: Net, h: string) => `${EXPLORER[net]}/tx/${h}`;

/** Batches looked at for a state the endpoint can prove; the newest filled one first. */
export const MAX_WALK_BACK = 20;

export interface VerifyOptions {
  /** Read transports per chain, in place of HTTP to the public endpoints. */
  transports?: Partial<Record<Net, Transport>>;
  /** Control pools to check; by default the committed record, when there is one. */
  control?: ControlDeployment | null;
  /** Tuning for the underlying reads (lag retries, sleep, log windows). */
  read?: Pick<ReadContext, 'lag' | 'sleep' | 'logRange' | 'concurrency'>;
  maxWalkBack?: number;
  /** Wall-clock budget for the whole run in ms (default 30 000); checks not reached are `skipped`. */
  timeoutMs?: number;
}

/** Default wall-clock budget of one run. */
export const DEFAULT_TIMEOUT_MS = 30_000;
/** Per-request timeout and retries on the public endpoints, so a dead one cannot hold a run for minutes. */
const REQUEST_TIMEOUT_MS = 8_000;
/** Tries per read that a lagging endpoint may refuse once or twice before it is called failed. */
const ASK_AGAIN = 3;

/** The first line of an error with every URL cut down to its origin: an endpoint's path may carry a key. */
export const short = (e: unknown): string => {
  const o = e as { shortMessage?: string; message?: string } | undefined;
  const first = (o?.shortMessage ?? o?.message ?? String(e)).split('\n')[0];
  const m = first.replace(/https?:\/\/[^\s"')\]]+/gi, (u) => {
    try {
      return new URL(u).origin;
    } catch {
      return '<url>';
    }
  });
  return m.length > 160 ? `${m.slice(0, 157)}...` : m;
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const uniq = (l: string[]) => [...new Set(l)];
const ok = (name: string, detail: string, links: string[] = []): Check => ({ name, status: 'ok', detail, links: uniq(links) });
const fail = (name: string, detail: string, links: string[] = []): Check => ({ name, status: 'fail', detail, links: uniq(links) });
const skip = (name: string, detail: string, links: string[] = []): Check => ({ name, status: 'skipped', detail, links: uniq(links) });

interface Cleared {
  log: Log;
  block: bigint;
  batchId: bigint;
  priceX96: bigint;
  buyQuoteIn: bigint;
  sellBaseIn: bigint;
  ammBaseDelta: bigint;
  ammQuoteDelta: bigint;
  filled: number;
  waiting: number;
}

function decodeCleared(log: Log): Cleared | undefined {
  // Event layout: topic1 = batchId; data = price, buyQuoteIn, sellBaseIn, ammBaseDelta, ammQuoteDelta, filled, waiting.
  const data = log.data.slice(2);
  if (data.length < 7 * 64 || !log.topics[1] || log.blockNumber == null) return undefined;
  const w = (i: number) => BigInt(`0x${data.slice(i * 64, (i + 1) * 64)}`);
  const signed = (i: number) => BigInt.asIntN(256, w(i));
  return {
    log,
    block: log.blockNumber,
    batchId: BigInt(log.topics[1]),
    priceX96: w(0),
    buyQuoteIn: w(1),
    sellBaseIn: w(2),
    ammBaseDelta: signed(3),
    ammQuoteDelta: signed(4),
    filled: Number(w(5)),
    waiting: Number(w(6)),
  };
}

/** Runs every check against `gemel`'s deployment and returns them in order. Never throws for a chain-read failure. */
export async function runChecks(gemel: Gemel, opts: VerifyOptions = {}): Promise<Check[]> {
  const deployment = gemel.deployment;
  const { rc, engine } = deployment.lasna;
  const mk = (net: Net) => createPublicClient({ chain: CHAINS[net], transport: opts.transports?.[net] ?? http(readRpcUrl(net), { timeout: REQUEST_TIMEOUT_MS, retryCount: 1 }) }) as PublicClient;
  const clients = { base: mk('base'), unichain: mk('unichain'), lasna: mk('lasna') };
  const ctx: ReadContext = { deployment, clients, ...opts.read };
  const lasna = clients.lasna;
  const maxWalk = opts.maxWalkBack ?? MAX_WALK_BACK;
  const checks: Check[] = [];
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const DEADLINE = 'deadline reached';
  /** Runs `f` until the run's deadline; false when it did not finish. */
  const before = async <T>(f: () => Promise<T>): Promise<{ done: true; value: T } | { done: false }> => {
    const left = deadline - Date.now();
    if (left <= 0) return { done: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<{ done: false }>((r) => {
      timer = setTimeout(() => r({ done: false }), left);
    });
    try {
      return await Promise.race([f().then((value) => ({ done: true as const, value })), late]);
    } finally {
      clearTimeout(timer);
    }
  };
  const guard = async (name: string, f: () => Promise<Check>) => {
    try {
      const r = await before(f);
      checks.push(r.done ? r.value : skip(name, DEADLINE));
    } catch (e) {
      checks.push(fail(name, `could not read the chain: ${short(e)}`));
    }
  };

  // 1. bytecode
  const code = async (net: Net, a: Address) => {
    const c = await clients[net].getCode({ address: a });
    return !!c && c !== '0x';
  };
  await guard('bytecode', async () => {
    const targets: [string, Net, Address][] = [
      ['clearing contract', 'lasna', rc],
      ['clearing engine', 'lasna', engine],
      ...(['base', 'unichain'] as const).flatMap((c): [string, Net, Address][] => [
        [`${c} hook`, c, deployment.chains[c].hook],
        [`${c} gETH`, c, deployment.chains[c].gEth],
      ]),
    ];
    const present = await Promise.all(targets.map(([, n, a]) => code(n, a)));
    const links = targets.map(([, n, a]) => addressLink(n, a));
    const missing = targets.filter((_, i) => !present[i]).map(([l]) => l);
    return missing.length
      ? fail('bytecode', `no contract code at: ${missing.join(', ')}`, links)
      : ok('bytecode', `code present at the clearing contract, its engine, both hooks and both gETH (${targets.length} contracts)`, links);
  });
  await guard('bytecode (control pools)', async () => {
    let control: ControlDeployment | null | undefined = opts.control;
    if (control === undefined) {
      try {
        control = loadControl();
      } catch (e) {
        if (!(e instanceof GemelNotDeployed)) throw e;
        control = null;
      }
    }
    if (!control) return skip('bytecode (control pools)', 'control pools are not deployed yet');
    const chains = ['base', 'unichain'] as const;
    const present = await Promise.all(chains.map((c) => code(c, POOL_MANAGER[c])));
    const links = chains.map((c) => addressLink(c, POOL_MANAGER[c]));
    const missing = chains.filter((_, i) => !present[i]);
    return missing.length
      ? fail('bytecode (control pools)', `no PoolManager code on ${missing.join(', ')}`, links)
      : ok('bytecode (control pools)', 'the control pools\' PoolManager has code on both chains', links);
  });

  // 2. callbacks bound to this clearing contract and the chain's callback proxy
  await guard('callback binding', async () => {
    const rows = await Promise.all(
      (['base', 'unichain'] as const).map(async (c) => {
        const hook = deployment.chains[c].hook;
        const rd = <T>(functionName: string) =>
          clients[c].readContract({ address: hook, abi: gemelHookAbi, functionName } as never) as Promise<T>;
        const [sender, proxy, gEthHook, lane] = await Promise.all([
          rd<Address>('_CALLBACK_SENDER'),
          rd<Address>('_SERVICE_PROVIDER'),
          clients[c].readContract({ address: deployment.chains[c].gEth, abi: gemelTokenAbi, functionName: 'hook' }),
          lasna.readContract({ address: rc, abi: gemelClearingAbi, functionName: 'lanes', args: [BigInt(CHAIN_INDEX[c])] }),
        ]);
        const problems: string[] = [];
        if (!same(sender, rc)) problems.push(`${c} hook takes callbacks from ${sender}, not this clearing contract`);
        if (!same(proxy, CALLBACK_PROXY[c])) problems.push(`${c} hook pays callback proxy ${proxy}, expected ${CALLBACK_PROXY[c]}`);
        if (!same(gEthHook, hook)) problems.push(`${c} gETH is bound to ${gEthHook}, not this hook`);
        if (!same(lane[1], hook)) problems.push(`the clearing contract's ${c} lane points at ${lane[1]}, not this hook`);
        return problems;
      }),
    );
    const links = [addressLink('lasna', rc), ...(['base', 'unichain'] as const).map((c) => addressLink(c, deployment.chains[c].hook))];
    const problems = rows.flat();
    return problems.length
      ? fail('callback binding', problems.join('; '), links)
      : ok('callback binding', 'both hooks accept callbacks only from this clearing contract through their chain\'s callback proxy, and the clearing contract routes to them both', links);
  });

  // The batches the next three checks work on, newest first.
  let cleared: Cleared[] = [];
  let scanFailure: string | undefined;
  try {
    const scanned = await before(async () => {
    const head = BigInt(await lasna.getBlockNumber());
    const isCleared = (l: Log) => !!decodeCleared(l) && l.address.toLowerCase() === rc.toLowerCase();
    const logs = await scanBackward(
      lasna,
      {
        address: rc,
        topics: [batchClearedTopic()],
        fromBlock: deployment.lasna.deployBlock,
        toBlock: head,
      },
      { maxRange: BigInt(ctx.logRange?.lasna ?? 10_000), enough: (l) => l.filter(isCleared).length >= maxWalk * 2 },
    );
    return logs.map(decodeCleared).filter((c): c is Cleared => !!c).reverse();
    });
    if (scanned.done) cleared = scanned.value;
    else scanFailure = DEADLINE;
  } catch (e) {
    scanFailure = short(e);
  }
  const filledBatches = cleared.filter((c) => c.filled > 0).slice(0, maxWalk);
  const noBatch = (name: string) =>
    scanFailure === DEADLINE
      ? skip(name, DEADLINE)
      : scanFailure
      ? fail(name, `could not read the clearing contract's batches: ${scanFailure}`)
      : skip(name, 'no batch with a fill has cleared on this deployment yet');

  // Reserves of the clearing contract at a block; a node without historical state says so, and that is a `skipped`.
  const pause = opts.read?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** Asks again (a balanced endpoint can answer from a node a block behind) before giving up; the last error stands. */
  const again = async <T>(f: () => Promise<T>, attempts = ASK_AGAIN): Promise<T> => {
    for (let i = 1; ; i++) {
      try {
        return await f();
      } catch (e) {
        if (i >= attempts) throw e;
        await pause(1000 * i);
      }
    }
  };
  const reservesMemo = new Map<bigint, Promise<{ base: bigint; quote: bigint }>>();
  const reservesAt = (block: bigint) => {
    let p = reservesMemo.get(block);
    if (!p) {
      p = again(() => lasna.readContract({ address: rc, abi: gemelClearingAbi, functionName: 'reserves', blockNumber: block })).then(
        ([base, quote]) => ({ base, quote }),
      );
      // A refusal is not remembered: the next ask goes to the endpoint again.
      p.catch(() => reservesMemo.delete(block));
      reservesMemo.set(block, p);
    }
    return p;
  };
  const historyDenied = (e: unknown) => `historical read failed: ${short(e)}`;

  const latest = filledBatches[0];
  const verifiedLinks = (c: Cleared) => [addressLink('lasna', rc), txLink('lasna', c.log.transactionHash ?? '0x')];

  // 3. the latest batch's single price, re-derived
  await guard('batch price', async () => {
    if (!latest) return noBatch('batch price');
    const label = `batch ${latest.batchId} (Lasna block ${latest.block})`;
    let r: { base: bigint; quote: bigint };
    try {
      r = await reservesAt(latest.block - 1n);
    } catch (e) {
      return skip('batch price', `${label}: ${historyDenied(e)}`, verifiedLinks(latest));
    }
    const derived = priceFromTotals(latest.buyQuoteIn, latest.sellBaseIn, r.base, r.quote, FEE_PIPS);
    return derived === latest.priceX96
      ? ok('batch price', `${label}: price ${latest.priceX96} re-derived from its orders (${latest.buyQuoteIn} USDC units in, ${latest.sellBaseIn} gETH wei in) and the reserves before it (${r.base} / ${r.quote})`, verifiedLinks(latest))
      : fail('batch price', `${label}: logged price ${latest.priceX96}, re-derived ${derived} from its totals and the reserves before it`, verifiedLinks(latest));
  });

  // 4. the batch's pool deltas against the reserves, walking back to a batch the node can prove
  let verified: Cleared | undefined;
  await guard('reserve change', async () => {
    if (!latest) return noBatch('reserve change');
    let denied: unknown;
    let tried = 0;
    for (const c of filledBatches) {
      let before: { base: bigint; quote: bigint };
      let after: { base: bigint; quote: bigint };
      try {
        [before, after] = await Promise.all([reservesAt(c.block - 1n), reservesAt(c.block)]);
      } catch (e) {
        denied = e;
        break;
      }
      tried++;
      if (after.base - before.base === c.ammBaseDelta && after.quote - before.quote === c.ammQuoteDelta) {
        verified = c;
        const where = c === latest ? 'the latest batch' : `batch ${c.batchId}, ${tried - 1} newer filled batch${tried === 2 ? '' : 'es'} did not isolate`;
        return ok('reserve change', `${where}: reserves moved by (${c.ammBaseDelta}, ${c.ammQuoteDelta}) across Lasna block ${c.block}, exactly the batch's pool deltas (batch ${c.batchId} verified)`, verifiedLinks(c));
      }
    }
    if (denied !== undefined) {
      return skip('reserve change', `${historyDenied(denied)}; ${tried} filled batch${tried === 1 ? '' : 'es'} compared before it refused, none matched`, verifiedLinks(latest));
    }
    return fail('reserve change', `none of the last ${tried} filled batches moved the reserves by its logged deltas (newest: batch ${latest.batchId})`, verifiedLinks(latest));
  });

  // 5. every fill of the verified batch equals the pricing formula at the batch's price
  await guard('fills', async () => {
    const batch = verified;
    if (!batch) return skip('fills', latest ? 'no batch was verified against the reserves above' : 'no batch with a fill has cleared on this deployment yet');
    const name = 'fills';
    const links = verifiedLinks(batch);
    // Tracing joins logs from three public endpoints that trail one another by a block or two: look again until every
    // leg is served, and skip only after the last try, saying what was missing.
    let view: BatchView | undefined;
    let settled: BatchView['orders'] = [];
    let why = '';
    for (let i = 1; i <= ASK_AGAIN + 1; i++) {
      try {
        view = await batchView(ctx, batch.log);
        settled = view.orders.filter((o) => o.batch?.batchId === batch.batchId && o.outcome === 'filled' && o.settle);
        if (!view.incomplete && settled.length === batch.filled) break;
        why = `found ${settled.length} of its ${batch.filled} fills${view.incomplete ? ' and a leg of the trace was not served' : ''}`;
        view = undefined;
      } catch (e) {
        why = `its orders could not be traced (${short(e)})`;
        view = undefined;
      }
      if (i <= ASK_AGAIN) await pause(1500 * i);
    }
    if (!view) return skip(name, `batch ${batch.batchId}: ${why} after ${ASK_AGAIN + 1} tries`, links);
    let r: { base: bigint; quote: bigint };
    try {
      r = await reservesAt(batch.block - 1n);
    } catch (e) {
      return skip(name, `batch ${batch.batchId}: ${historyDenied(e)}`, links);
    }
    // Every filled order is active at the batch price, so clearing them as market orders reproduces it exactly.
    const orders: MathOrder[] = settled.map((o) => ({ isBuy: o.isBuy, amountIn: o.amountIn, minOut: 0n }));
    const c = clear(orders, r.base, r.quote, FEE_PIPS);
    const orderLinks = settled.flatMap((o) => [txLink(o.chain, o.originTx), ...(o.settle ? [txLink(o.chain, o.settle.tx)] : [])]);
    if (c.priceX96 !== batch.priceX96 || c.buyQuoteIn !== batch.buyQuoteIn || c.sellBaseIn !== batch.sellBaseIn) {
      return fail(name, `batch ${batch.batchId}: its fills clear to price ${c.priceX96} (${c.buyQuoteIn} in / ${c.sellBaseIn} in), not the logged ${batch.priceX96} (${batch.buyQuoteIn} / ${batch.sellBaseIn})`, [...links, ...orderLinks]);
    }
    const wrong = settled.filter((o, i) => o.amountOut !== c.amountOut[i]);
    return wrong.length
      ? fail(name, `batch ${batch.batchId}: ${wrong.map((o) => `${o.chain} #${o.orderId} paid ${o.amountOut}`).join(', ')} differ from the formula`, [...links, ...orderLinks])
      : ok(name, `batch ${batch.batchId}: ${settled.length} fill${settled.length === 1 ? '' : 's'} (${settled.map((o) => `${o.chain} #${o.orderId} ${o.amountOut}`).join(', ')}) each equal the floor of the amount in at the batch price`, [...links, ...orderLinks]);
  });

  // 6. one price, read twice
  await guard('one price', async () => {
    const read = () =>
      Promise.all(
        (['base', 'unichain'] as const).map(async (c) => {
          const rd = (functionName: 'lastBatchId' | 'lastPriceX96') =>
            clients[c].readContract({ address: deployment.chains[c].hook, abi: gemelHookAbi, functionName });
          const [id, price] = await Promise.all([rd('lastBatchId'), rd('lastPriceX96')]);
          return { id: BigInt(id), price: price as bigint };
        }),
      );
    const links = (['base', 'unichain'] as const).map((c) => addressLink(c, deployment.chains[c].hook));
    const logged = (id: bigint) => cleared.find((c) => c.batchId === id);
    let a = await read();
    // A clearing in flight leaves a hook a block or two behind: look again before judging ids that differ and cannot
    // be matched to a logged batch.
    for (let i = 0; i < 3 && a[0].id !== a[1].id && !(logged(a[0].id) && logged(a[1].id)); i++) {
      await (opts.read?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(1000);
      a = await read();
    }
    const [b, u] = a;
    if (b.id === 0n && u.id === 0n) return skip('one price', 'no batch settled yet', links);
    if (b.id === u.id) {
      if (b.price !== u.price) return fail('one price', `both hooks settled batch ${b.id} but read prices ${b.price} and ${u.price}`, links);
      const l = logged(b.id);
      if (l && l.priceX96 !== b.price) {
        return fail('one price', `both hooks read ${b.price} for batch ${b.id}, the clearing contract logged ${l.priceX96}`, [...links, ...verifiedLinks(l)]);
      }
      return ok('one price', `both hooks read price ${b.price} for batch ${b.id}${l ? ', the price the clearing contract logged' : ''}`, links);
    }
    // A hook only settles the batches that carry its own orders, so the ids may differ; each price must still be the
    // one the clearing contract logged for that batch.
    const lb = logged(b.id);
    const lu = logged(u.id);
    if (!lb || !lu) {
      return skip('one price', `the hooks last settled different batches (Base ${b.id}, Unichain ${u.id}) and one is outside the batches read`, links);
    }
    const bad = [
      ...(lb.priceX96 !== b.price ? [`Base batch ${b.id} reads ${b.price}, logged ${lb.priceX96}`] : []),
      ...(lu.priceX96 !== u.price ? [`Unichain batch ${u.id} reads ${u.price}, logged ${lu.priceX96}`] : []),
    ];
    return bad.length
      ? fail('one price', bad.join('; '), [...links, ...verifiedLinks(lb), ...verifiedLinks(lu)])
      : ok('one price', `the hooks last settled batches ${b.id} (Base) and ${u.id} (Unichain), each carrying its own orders; each reads exactly the one price the clearing contract logged for its batch`, [...links, ...verifiedLinks(lb), ...verifiedLinks(lu)]);
  });

  // 7. no debt
  await guard('no debt', async () => {
    const [rcDebt, base, unichain] = await Promise.all([
      lasna.readContract({ address: REACTIVE_SYSTEM, abi: payableAbi, functionName: 'debt', args: [rc] }),
      ...(['base', 'unichain'] as const).map((c) =>
        clients[c].readContract({ address: CALLBACK_PROXY[c], abi: payableAbi, functionName: 'debt', args: [deployment.chains[c].hook] }),
      ),
    ]);
    const links = [addressLink('lasna', rc), ...(['base', 'unichain'] as const).map((c) => addressLink(c, deployment.chains[c].hook))];
    const owed = [['the clearing contract', rcDebt], ['the Base hook', base], ['the Unichain hook', unichain]].filter(([, v]) => (v as bigint) > 0n);
    return owed.length
      ? fail('no debt', owed.map(([who, v]) => `${who} owes ${v}`).join('; '), links)
      : ok('no debt', 'the clearing contract owes the Reactive system nothing and neither hook owes its callback proxy', links);
  });

  return checks;
}

function batchClearedTopic(): Hex {
  const ev = (gemelClearingAbi as readonly { type: string; name?: string }[]).find((x) => x.type === 'event' && x.name === 'BatchCleared');
  if (!ev) throw new Error('no BatchCleared in the clearing ABI');
  return toEventSelector(ev as never);
}

export const exitCodeOf = (checks: readonly Check[]): 0 | 1 => (checks.some((c) => c.status === 'fail') ? 1 : 0);

const MARK: Record<Check['status'], string> = { ok: 'ok     ', fail: 'FAIL   ', skipped: 'skipped' };

export function render(checks: readonly Check[], instance: string, rpc: Record<Net, string>, ms: number): string {
  const lines = [`Gemel on-chain verification (${instance})`, ''];
  for (const c of checks) {
    lines.push(`[${MARK[c.status]}] ${c.name}: ${c.detail}`);
    for (const l of c.links) lines.push(`            ${l}`);
  }
  const n = (s: Check['status']) => checks.filter((c) => c.status === s).length;
  lines.push('', `${n('ok')} ok, ${n('skipped')} skipped, ${n('fail')} failed in ${(ms / 1000).toFixed(1)} s`);
  lines.push(`RPC: ${NETS.map((k) => `${k} ${rpc[k]}`).join(' · ')}`);
  return lines.join('\n');
}

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return 'custom transport';
  }
};

/** The CLI: prints the checks (or JSON) and returns the exit code. */
export async function main(
  argv: string[],
  opts: VerifyOptions & { out?: (s: string) => void; /** A record in place of the committed one (replays). */ deployment?: Deployment } = {},
): Promise<number> {
  const out = opts.out ?? ((s: string) => console.log(s));
  const i = argv.indexOf('--instance');
  const instance = (i >= 0 ? argv[i + 1] : 'main') as Instance;
  if (instance !== 'main' && instance !== 'ab7') {
    out(`unknown instance ${instance}: use main or ab7`);
    return 2;
  }
  const json = argv.includes('--json');
  const t = argv.indexOf('--timeout');
  const timeoutMs = t >= 0 ? Number(argv[t + 1]) * 1000 : opts.timeoutMs;
  if (timeoutMs !== undefined && !(timeoutMs > 0)) {
    out('--timeout takes a number of seconds above 0');
    return 2;
  }
  const t0 = Date.now();
  const gemel = createGemel({ instance, transports: opts.transports, read: opts.read, ...(opts.deployment ? { deployment: opts.deployment } : {}) });
  const checks = await runChecks(gemel, { ...opts, timeoutMs });
  const ms = Date.now() - t0;
  const rpc = Object.fromEntries(NETS.map((n) => [n, opts.transports?.[n] ? 'custom transport' : originOf(readRpcUrl(n))])) as Record<Net, string>;
  out(json ? JSON.stringify({ instance, ms, rpc, checks }, null, 2) : render(checks, instance, rpc, ms));
  return exitCodeOf(checks);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(short(e));
      process.exit(1);
    },
  );
}
