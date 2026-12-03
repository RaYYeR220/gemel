// Live liquidity round trip: deposit on Base, shares minted on Lasna, withdraw everything through Unichain.
//
//   pnpm --filter @gemel/bench exec tsx src/lp.ts
//
// Signs with GEMEL_BENCH_KEY. Writes results/lp.json. A withdrawal is paid on the chain it was requested on, and what
// that chain's custody cannot cover is paid on the other chain to the same address; the result records which happened.
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, erc20Abi, formatEther, formatUnits, http, parseEventLogs, type Hex, type PublicClient } from 'viem';
import { CHAINS, FEE_PIPS, LpResult, Q96, createGemel, gemelClearingAbi, gemelHookAbi, readRpcUrl, sendRpcUrl, type ChainKey } from '@gemel/sdk';
import { loadAccount } from './keys.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CHAIN_KEYS: readonly ChainKey[] = ['base', 'unichain'];
const LREACT = 10n ** 18n;
const POLL_MS = 500;
const MIN_BASE = 10n ** 15n;
const MIN_QUOTE = 1_000_000n;
const REJECTED = 2n ** 64n - 1n;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const origin = (u: string) => new URL(u).origin;

/** The USDC leg (6 dp) for 1 USDC, raised so the matching gETH leg at `mid` clears its minimum, at most 2 USDC. */
export function sizeDeposit(midPriceX96: bigint): { quote: bigint; base: bigint } {
  let quote = MIN_QUOTE;
  let base = (quote * Q96) / midPriceX96;
  if (base < MIN_BASE) {
    // Smallest 0.01 USDC step with the gETH leg 2% over its minimum.
    const need = (MIN_BASE * 102n * midPriceX96) / (100n * Q96);
    quote = ((need + 9_999n) / 10_000n) * 10_000n;
    base = (quote * Q96) / midPriceX96;
  }
  if (quote > 2_000_000n || base < MIN_BASE) throw new Error(`a matching deposit needs ${formatUnits(quote, 6)} USDC, over the 2 USDC cap`);
  return { quote, base };
}

function gitSha(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
  } catch {
    return 'unknown';
  }
}

export async function main(): Promise<number> {
  const account = loadAccount('GEMEL_BENCH_KEY');
  const gemel = createGemel({ account });
  const me = account.address;
  const d = gemel.deployment;
  const rc = d.lasna.rc;
  const mk = (url: (c: ChainKey | 'lasna') => string) =>
    Object.fromEntries((['base', 'unichain', 'lasna'] as const).map((c) => [c, createPublicClient({ chain: CHAINS[c], transport: http(url(c)) })])) as unknown as Record<ChainKey | 'lasna', PublicClient>;
  const read = mk(readRpcUrl);
  const send = mk((c) => (c === 'lasna' ? readRpcUrl('lasna') : sendRpcUrl(c)));

  const s0 = await gemel.status();
  if (s0.rc.debt > 0n || s0.rc.balance < 3n * LREACT) throw new Error(`clearing contract holds ${formatEther(s0.rc.balance)} lREACT, debt ${s0.rc.debt}: not running`);
  const sharesOf = () => read.lasna.readContract({ address: rc, abi: gemelClearingAbi, functionName: 'sharesOf', args: [me] });
  const sharesBefore = await sharesOf();
  const balances = async () => {
    let usdc = 0n;
    let geth = 0n;
    for (const c of CHAIN_KEYS) {
      usdc += await read[c].readContract({ address: d.chains[c].usdc, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
      geth += await read[c].readContract({ address: d.chains[c].gEth, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
    }
    return { usdc, geth };
  };
  const bal0 = await balances();
  const size = sizeDeposit(s0.midPriceX96);
  console.log(`deposit on Base: ${formatUnits(size.quote, 6)} USDC + ${formatEther(size.base)} gETH at mid; bench shares before ${sharesBefore}`);

  const lasnaFrom = await read.lasna.getBlockNumber();
  // ---- deposit
  const sentAt = Date.now();
  const depositTx = await gemel.deposit('base', size.base, size.quote);
  const dRc = await send.base.waitForTransactionReceipt({ hash: depositTx, timeout: 90_000, pollingInterval: 500 });
  if (dRc.status !== 'success') throw new Error(`deposit reverted: ${depositTx}`);
  const dLog = parseEventLogs({ abi: gemelHookAbi, eventName: 'LiquidityDeposited', logs: dRc.logs })[0];
  const dTime = await gemel.blockTimeMs('base', dRc.blockNumber);
  console.log(`deposit ${depositTx} in block ${dRc.blockNumber}`);

  let shares = 0n;
  while (Date.now() - sentAt < 180_000) {
    shares = (await sharesOf()) - sharesBefore;
    if (shares > 0n) break;
    await sleep(POLL_MS);
  }
  const clientMs = Date.now() - sentAt;
  if (shares <= 0n) throw new Error('no shares were minted within 180 s');
  const mintedLogs = await read.lasna.getLogs({
    address: rc,
    event: gemelClearingAbi.find((x) => x.type === 'event' && x.name === 'SharesMinted') as never,
    args: { lp: me } as never,
    fromBlock: lasnaFrom,
    toBlock: 'latest',
  });
  const minted = (mintedLogs as unknown as { transactionHash: Hex; blockNumber: bigint }[])[0];
  if (!minted) throw new Error('SharesMinted not found on Lasna');
  console.log(`shares ${shares} minted in Lasna block ${minted.blockNumber} (${minted.transactionHash}), ${clientMs} ms client time`);

  // ---- withdrawal, everything, through Unichain
  const total = await sharesOf();
  const baseHead = await read.base.getBlockNumber();
  const uniHead = await read.unichain.getBlockNumber();
  const lasnaAtRequest = await read.lasna.getBlockNumber();
  const requestTx = await gemel.requestWithdraw('unichain', total, 0n, 0n);
  const rRc = await send.unichain.waitForTransactionReceipt({ hash: requestTx, timeout: 90_000, pollingInterval: 500 });
  if (rRc.status !== 'success') throw new Error(`withdraw request reverted: ${requestTx}`);
  const wLog = parseEventLogs({ abi: gemelHookAbi, eventName: 'WithdrawRequested', logs: rRc.logs })[0];
  const rTime = await gemel.blockTimeMs('unichain', rRc.blockNumber);
  console.log(`withdraw request ${requestTx} (${total} shares) in Unichain block ${rRc.blockNumber}`);

  const ev = (name: string) => gemelClearingAbi.find((x) => x.type === 'event' && x.name === name) as never;
  const t1 = Date.now();
  let burned: { transactionHash: Hex; blockNumber: bigint } | undefined;
  let queued: { args: { opId: bigint; chain: number; baseAmount: bigint; quoteAmount: bigint }; transactionHash: Hex; blockNumber: bigint }[] = [];
  let rejectedReason: number | undefined;
  const refusals: string[] = [];
  while (Date.now() - t1 < 240_000) {
    const logs = (await read.lasna.getLogs({ address: rc, event: ev('SharesBurned'), args: { lp: me } as never, fromBlock: lasnaAtRequest, toBlock: 'latest' })) as unknown as { transactionHash: Hex; blockNumber: bigint }[];
    burned = logs[0];
    const rej = await read.lasna.getLogs({ address: rc, event: ev('WithdrawRejected'), fromBlock: lasnaAtRequest, toBlock: 'latest' });
    const mine = (rej as unknown as { args: { chain: number; withdrawId: bigint; reason: number } }[]).find((l) => Number(l.args.chain) === 1 && l.args.withdrawId === wLog.args.withdrawId);
    if (mine) {
      rejectedReason = Number(mine.args.reason);
      refusals.push(`withdraw request ${wLog.args.withdrawId} was refused with reason ${rejectedReason}`);
      break;
    }
    if (burned) {
      queued = (await read.lasna.getLogs({ address: rc, event: ev('LpPayoutQueued'), args: { lp: me } as never, fromBlock: lasnaAtRequest, toBlock: 'latest' })) as never;
      if (queued.length > 0) break;
    }
    await sleep(POLL_MS);
  }
  if (!burned) throw new Error(refusals[0] ?? 'the withdrawal was not valued within 240 s');

  // Payouts: each queued op is paid by its own `payLp`, which logs `LpPaid` on that chain's hook.
  const payouts: LpResult['payouts'] = [];
  const heads: Record<ChainKey, bigint> = { base: baseHead, unichain: uniHead };
  for (const q of queued) {
    const chain: ChainKey = Number(q.args.chain) === 0 ? 'base' : 'unichain';
    let paid: { transactionHash: Hex; blockNumber: bigint } | undefined;
    const t2 = Date.now();
    while (Date.now() - t2 < 180_000 && !paid) {
      const logs = (await read[chain].getLogs({
        address: d.chains[chain].hook,
        event: gemelHookAbi.find((x) => x.type === 'event' && x.name === 'LpPaid') as never,
        args: { opId: q.args.opId } as never,
        fromBlock: heads[chain],
        toBlock: 'latest',
      })) as unknown as { transactionHash: Hex; blockNumber: bigint }[];
      paid = logs[0];
      if (!paid) await sleep(POLL_MS);
    }
    const row: LpResult['payouts'][number] = {
      opId: q.args.opId.toString(),
      chain,
      baseAmount: q.args.baseAmount.toString(),
      quoteAmount: q.args.quoteAmount.toString(),
      queuedLasnaTx: q.transactionHash,
      queuedLasnaBlock: q.blockNumber.toString(),
      status: paid ? 'paid' : 'unpaid',
    };
    if (paid) {
      const t = await gemel.blockTimeMs(chain, paid.blockNumber);
      Object.assign(row, { payTx: paid.transactionHash, payBlock: paid.blockNumber.toString(), payTsMs: t.tsMs, resolutionMs: t.resolutionMs });
    } else {
      refusals.push(`payout ${q.args.opId} on ${chain} was not paid within 180 s`);
    }
    payouts.push(row);
    console.log(`payout #${row.opId} on ${chain}: ${row.baseAmount} gETH wei, ${row.quoteAmount} USDC raw, ${row.status}`);
  }

  const paidTimes = payouts.filter((p) => p.payTsMs !== undefined).map((p) => p.payTsMs!);
  const chainsPaid = new Set(payouts.map((p) => p.chain));
  const path: LpResult['path'] =
    payouts.length === 0 ? 'none' : chainsPaid.size === 2 ? 'split-across-chains' : chainsPaid.has('unichain') ? 'requested-chain-only' : 'other-chain-only';

  const s1 = await gemel.status();
  const bal1 = await balances();
  const result = LpResult.parse({
    schema: 'gemel.lp/1',
    generatedAt: new Date().toISOString(),
    gitSha: gitSha(),
    inputs: {
      gitShaMeaning: 'code version that wrote this file',
      script: 'apps/bench/src/lp.ts',
      lp: me,
      sharesBeforeDeposit: sharesBefore.toString(),
      feePips: FEE_PIPS,
      minimums: { base: MIN_BASE.toString(), quote: MIN_QUOTE.toString() },
      deployment: { rc, base: d.chains.base.hook, unichain: d.chains.unichain.hook },
      rpc: Object.fromEntries(CHAIN_KEYS.flatMap((c) => [[c, origin(readRpcUrl(c))], [`${c}Send`, origin(sendRpcUrl(c))]]).concat([['lasna', origin(readRpcUrl('lasna'))]])),
    },
    instance: d.instance,
    deposit: {
      chain: 'base',
      tx: depositTx,
      block: dRc.blockNumber.toString(),
      tsMs: dTime.tsMs,
      resolutionMs: dTime.resolutionMs,
      depositId: dLog.args.depositId.toString(),
      baseAmount: size.base.toString(),
      quoteAmount: size.quote.toString(),
      midPriceX96: s0.midPriceX96.toString(),
    },
    mint: { shares: shares.toString(), lasnaTx: minted.transactionHash, lasnaBlock: minted.blockNumber.toString(), clientMsFromDepositSent: clientMs, pollMs: POLL_MS },
    withdrawal: {
      chain: 'unichain',
      requestTx,
      block: rRc.blockNumber.toString(),
      tsMs: rTime.tsMs,
      resolutionMs: rTime.resolutionMs,
      withdrawId: wLog.args.withdrawId.toString(),
      shares: total.toString(),
      minBase: '0',
      minQuote: '0',
      burnLasnaTx: burned.transactionHash,
      burnLasnaBlock: burned.blockNumber.toString(),
      ...(rejectedReason !== undefined ? { rejectedReason } : {}),
    },
    payouts,
    path,
    msRequestToFirstPayout: paidTimes.length ? Math.min(...paidTimes) - rTime.tsMs : null,
    msRequestToLastPayout: paidTimes.length ? Math.max(...paidTimes) - rTime.tsMs : null,
    refusals,
    notes: [
      'No Lasna timestamp is used. The deposit to shares figure is the local clock from handing the deposit to the RPC until polling (every 500 ms) saw the shares, so it includes RPC round trips; the Lasna blocks of the mint and the burn are given instead.',
      'Request to payout figures are block times on each chain\'s own clock (Base 200 ms resolution, Unichain 1 s): the request is a Unichain block time, a payout on Base is a Base block time, so a split payout carries any offset between the two clocks.',
      'Shares mature after 5 Lasna blocks. The withdrawal is valued only while no settlement is open, then paid by payLp callbacks: the requested chain first, the rest from the other chain to the same address.',
      'The Lasna reactions that queue and acknowledge each payout are not individually listed; the queueing transaction of each payout is.',
    ],
    units: { gETH: 'wei (18 dp)', USDC: 'raw units (6 dp); 1000000 = 1 USDC', shares: 'raw share units', lREACT: 'wei (18 dp)', ms: 'milliseconds' },
    spent: {
      lreactWei: (s0.rc.balance - s1.rc.balance).toString(),
      usdcNet: (bal0.usdc - bal1.usdc).toString(),
      gEthNet: (bal0.geth - bal1.geth).toString(),
    },
  });
  const out = join(root, 'results/lp.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  console.log(`path ${path}; request -> first payout ${result.msRequestToFirstPayout} ms, last ${result.msRequestToLastPayout} ms`);
  console.log(`lREACT ${formatEther(s0.rc.balance)} -> ${formatEther(s1.rc.balance)}; net USDC ${bal0.usdc - bal1.usdc}, gETH ${bal0.geth - bal1.geth} raw`);
  return payouts.length > 0 && payouts.every((p) => p.status === 'paid') && rejectedReason === undefined ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? `${e.name}: ${e.message}` : e);
      process.exit(1);
    },
  );
}
