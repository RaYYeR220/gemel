/**
 * `pnpm proof:check`: zero keys, public RPCs only. Every transaction hash linked from PROOF.md has a receipt on its chain
 * with the expected status (1, or 0 when the link is followed by `<!-- status 0 -->`: the negative controls), and every address linked
 * from PROOF.md or recorded in contracts/deployments has code. The committed deployment transactions are checked too.
 * Public RPCs lag, so each read retries; anything that still fails is reported and the exit code is 1.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPublicClient, http, type Hex } from 'viem';
import { readRpcUrl } from '@gemel/sdk';
import { REPO_ROOT } from './render.ts';

type Net = 'base' | 'unichain' | 'lasna';
export interface TxRef {
  net: Net;
  hash: Hex;
  expect: 0 | 1;
  where: string;
}
export interface AddrRef {
  net: Net;
  addr: Hex;
  where: string;
}

const HOSTS: Record<string, Net> = { 'sepolia.basescan.org': 'base', 'sepolia.uniscan.xyz': 'unichain', 'lasna.reactscan.net': 'lasna' };
const LINK = /https:\/\/(sepolia\.basescan\.org|sepolia\.uniscan\.xyz|lasna\.reactscan\.net)\/(tx|address)\/(0x[0-9a-fA-F]+)(\)?\s*<!-- status 0 -->)?/g;
const POOL_ID_MARK = '<!-- pool id -->';
const BARE_HASH = /0x[0-9a-fA-F]{64}\b/g;

/** Reads every explorer link in a Markdown file. A hash with no explorer link on its line is an error: its chain is unknown. */
export function extractProof(text: string, file = 'PROOF.md'): { txs: TxRef[]; addrs: AddrRef[]; problems: string[] } {
  const txs: TxRef[] = [];
  const addrs: AddrRef[] = [];
  const problems: string[] = [];
  text.split('\n').forEach((line, i) => {
    const where = `${file}:${i + 1}`;
    const linked = new Set<string>();
    for (const m of line.matchAll(LINK)) {
      const net = HOSTS[m[1]];
      const value = m[3] as Hex;
      const expect: 0 | 1 = m[4] ? 0 : 1;
      if (m[2] === 'tx') {
        if (!/^0x[0-9a-fA-F]{64}$/.test(value)) problems.push(`${where}: malformed tx hash ${value}`);
        else txs.push({ net, hash: value.toLowerCase() as Hex, expect, where });
      } else if (!/^0x[0-9a-fA-F]{40}$/.test(value)) problems.push(`${where}: malformed address ${value}`);
      else addrs.push({ net, addr: value as Hex, where });
      linked.add(value.toLowerCase());
    }
    // A Uniswap v4 pool id is a bytes32 that is not a transaction; the line says so with `<!-- pool id -->`.
    if (line.includes(POOL_ID_MARK)) return;
    for (const h of line.match(BARE_HASH) ?? []) if (!linked.has(h.toLowerCase())) problems.push(`${where}: hash ${h} has no explorer link, so its chain is unknown`);
  });
  return { txs, addrs, problems };
}

/** The committed deployment: its transactions (status as recorded) and every contract address. */
export function deploymentRefs(root: string): { txs: TxRef[]; addrs: AddrRef[] } {
  const dir = join(root, 'contracts/deployments');
  const txs: TxRef[] = [];
  const addrs: AddrRef[] = [];
  const read = (f: string) => (existsSync(join(dir, f)) ? (JSON.parse(readFileSync(join(dir, f), 'utf8')) as unknown) : undefined);
  const finals = read('txs-final.json');
  if (Array.isArray(finals)) {
    for (const t of finals as { chain: Net; hash: Hex; status: number; kind: string; address?: Hex }[]) {
      txs.push({ net: t.chain, hash: t.hash.toLowerCase() as Hex, expect: t.status === 0 ? 0 : 1, where: `txs-final.json ${t.hash.slice(0, 10)}` });
      if (t.kind.startsWith('CREATE') && t.address) addrs.push({ net: t.chain, addr: t.address, where: `txs-final.json ${t.hash.slice(0, 10)}` });
    }
  }
  for (const [file, net] of [['84532.json', 'base'], ['1301.json', 'unichain'], ['lasna.json', 'lasna']] as const) {
    const d = read(file) as Record<string, unknown> | undefined;
    for (const k of ['hook', 'gEth', 'rc', 'engine', 'operations', 'lpOps']) {
      const v = d?.[k];
      if (typeof v === 'string') addrs.push({ net, addr: v as Hex, where: `${file} ${k}` });
    }
  }
  return { txs, addrs };
}

export interface Chain {
  receiptStatus(net: Net, hash: Hex): Promise<'success' | 'reverted' | null>;
  hasCode(net: Net, addr: Hex): Promise<boolean>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries `fn` while it throws or returns null: public RPCs lag and drop requests. */
async function retried<T>(fn: () => Promise<T | null>, attempts: number, delayMs: number): Promise<{ value: T | null; error?: string }> {
  let error: string | undefined;
  for (let i = 0; i < attempts; i++) {
    try {
      const v = await fn();
      if (v !== null) return { value: v };
      error = undefined;
    } catch (e) {
      error = e instanceof Error ? e.message.split('\n')[0] : String(e);
    }
    if (i < attempts - 1) await sleep(delayMs * (i + 1));
  }
  return { value: null, error };
}

export function publicChain(): Chain {
  const clients = new Map<Net, ReturnType<typeof createPublicClient>>();
  const client = (net: Net) => {
    let c = clients.get(net);
    if (!c) clients.set(net, (c = createPublicClient({ transport: http(readRpcUrl(net), { timeout: 15_000, retryCount: 2 }) })));
    return c;
  };
  return {
    async receiptStatus(net, hash) {
      try {
        return (await client(net).getTransactionReceipt({ hash })).status;
      } catch (e) {
        if (e instanceof Error && e.name === 'TransactionReceiptNotFoundError') return null;
        throw e;
      }
    },
    async hasCode(net, addr) {
      const code = await client(net).getCode({ address: addr });
      return !!code && code !== '0x';
    },
  };
}

export interface CheckOptions {
  attempts?: number;
  delayMs?: number;
  concurrency?: number;
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) await fn(items[next++]); }));
}

/** Checks every ref and returns one line per failure; empty means everything held. */
export async function checkRefs(txs: TxRef[], addrs: AddrRef[], chain: Chain, opts: CheckOptions = {}): Promise<{ failures: string[]; checkedTxs: number; checkedAddrs: number }> {
  const attempts = opts.attempts ?? 4;
  const delayMs = opts.delayMs ?? 2000;
  const failures: string[] = [];
  const uniqueTx = [...new Map(txs.map((t) => [`${t.net}:${t.hash}:${t.expect}`, t])).values()];
  const uniqueAddr = [...new Map(addrs.map((a) => [`${a.net}:${a.addr.toLowerCase()}`, a])).values()];
  await pool(uniqueTx, opts.concurrency ?? 4, async (t) => {
    const r = await retried(() => chain.receiptStatus(t.net, t.hash), attempts, delayMs);
    const want = t.expect === 1 ? 'success' : 'reverted';
    if (r.value === null) failures.push(`${t.where}: no receipt for ${t.hash} on ${t.net}${r.error ? ` (${r.error})` : ''}`);
    else if (r.value !== want) failures.push(`${t.where}: ${t.hash} on ${t.net} has status ${r.value}, expected ${want}`);
  });
  await pool(uniqueAddr, opts.concurrency ?? 4, async (a) => {
    const r = await retried(async () => ((await chain.hasCode(a.net, a.addr)) ? true : null), attempts, delayMs);
    if (r.value === null) failures.push(`${a.where}: no code at ${a.addr} on ${a.net}${r.error ? ` (${r.error})` : ''}`);
  });
  return { failures: failures.sort(), checkedTxs: uniqueTx.length, checkedAddrs: uniqueAddr.length };
}

export async function proofCheck(root = REPO_ROOT, chain: Chain = publicChain(), opts: CheckOptions = {}): Promise<number> {
  const dep = deploymentRefs(root);
  const proofPath = join(root, 'PROOF.md');
  const proof = existsSync(proofPath) ? extractProof(readFileSync(proofPath, 'utf8')) : { txs: [], addrs: [], problems: [] };
  if (!existsSync(proofPath)) console.warn('PROOF.md is not in the tree yet: checking the committed deployment only.');
  const res = await checkRefs([...dep.txs, ...proof.txs], [...dep.addrs, ...proof.addrs], chain, opts);
  if (existsSync(proofPath) && proof.txs.length === 0) proof.problems.push('PROOF.md has no transaction links: nothing in it can be checked');
  const failures = [...proof.problems, ...res.failures];
  console.log(`checked ${res.checkedTxs} transactions and ${res.checkedAddrs} addresses`);
  for (const f of failures) console.error(`FAIL ${f}`);
  console.log(failures.length ? `${failures.length} failure(s)` : 'every transaction has its expected status and every address has code');
  return failures.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  proofCheck().then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
