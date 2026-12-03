import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
  toHex,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import { erc20Abi, gemelClearingAbi } from '../abi/index.ts';
import { CHAINS, readRpcUrl, sendRpcUrl } from '../chains.ts';
import { loadDeployment } from '../deployments.ts';
import { DEFAULT_SLIPPAGE_BPS, minOutFromQuote, quoteFromState } from '../quote.ts';
import type { ChainKey, SwapRoute } from '../results.ts';
import type { Deployment } from '../types.ts';
import { approvalsNeeded } from './approvals.ts';
import { depositCall, reclaimCall, requestWithdrawCall, type Call } from './lp.ts';
import { SWAP_ROUTE, routerAddress } from './route.ts';
import {
  ROUTER_TTL_SEC,
  SWAP_GAS_LIMIT,
  SwapReverted,
  blockTimeMs,
  orderPlacedIn,
  swapCall,
  validateSwap,
  type PlacedOrder,
  type RawBlockTime,
  type ResolvedSwap,
  type SwapParams,
} from './swap.ts';

export * from './hookData.ts';
export * from './route.ts';
export * from './swap.ts';
export * from './lp.ts';
export * from './approvals.ts';

export class TxReverted extends Error {
  constructor(public readonly chain: ChainKey, public readonly txHash: Hex) {
    super(`transaction on ${chain} reverted: ${txHash}`);
    this.name = 'TxReverted';
  }
}

export interface WriterOptions {
  /** Signs locally; keys never leave the process. */
  account: LocalAccount;
  /** Defaults to the committed `main` deployment. */
  deployment?: Deployment;
  /** Per chain: reads default to the chain's read RPC, sends to `sendRpcUrl(chain)`. */
  transports?: Partial<Record<ChainKey, { read?: Transport; send?: Transport }>>;
  /** Reads the clearing contract's reserves on Reactive, to derive a swap's minimum fill from a quote. */
  lasna?: Transport;
  route?: Partial<Record<ChainKey, SwapRoute>>;
  /** Clock in ms. */
  now?: () => number;
}

export interface GemelWriter {
  address: Address;
  /**
   * Signs a swap at `nonce` without sending it. Size and deadline are checked before any RPC call. A swap with no
   * `minOut` gets one from a fresh quote less `slippageBps` (default 50); `minOut: 0n` opts out of any protection.
   */
  signSwap(p: SwapParams, nonce: number): Promise<Hex>;
  /** `p` with its minimum fill decided: as given, or from a quote at the clearing contract's current reserves. */
  resolveMinOut(p: SwapParams): Promise<ResolvedSwap>;
  /** Sends a signed swap and waits for the hook to take it: `broadcast`, then `placedBy`. */
  sendSigned(chain: ChainKey, raw: Hex, sentAtMs?: number): Promise<PlacedOrder>;
  /**
   * Hands a signed transaction to the chain's send endpoint and returns its hash without waiting for a receipt. An
   * endpoint that already holds the same transaction counts as accepted.
   */
  broadcast(chain: ChainKey, raw: Hex): Promise<Hex>;
  /** Waits for a broadcast swap's receipt and reads the order the hook took. */
  placedBy(chain: ChainKey, txHash: Hex, sentAtMs: number): Promise<PlacedOrder>;
  /** The signer's next nonce on `chain`, counting transactions the send endpoint holds as pending. */
  pendingNonce(chain: ChainKey): Promise<number>;
  /** What the signer holds on `chain`, raw: ETH for gas, and the pool's two tokens. */
  holdings(chain: ChainKey): Promise<Holdings>;
  swap(p: SwapParams): Promise<PlacedOrder>;
  /** Sends whatever approvals the chain's swap route still lacks for USDC and gETH; returns their hashes. */
  ensureApprovals(chain: ChainKey): Promise<Hex[]>;
  deposit(chain: ChainKey, baseAmount: bigint, quoteAmount: bigint): Promise<Hex>;
  requestWithdraw(chain: ChainKey, shares: bigint, minBase: bigint, minQuote: bigint): Promise<Hex>;
  reclaim(chain: ChainKey, orderId: bigint): Promise<Hex>;
}

/** A signer's balances on one chain, raw units (ETH and gETH 18 decimals, USDC 6). */
export interface Holdings {
  eth: bigint;
  usdc: bigint;
  gEth: bigint;
}

/** Send endpoints answer a resend of a transaction they hold with one of these; it is not a failure. */
const ALREADY_KNOWN = /\b(already known|known transaction|already imported)\b/i;

const POLL_MS: Record<ChainKey, number> = { base: 200, unichain: 500 };
const RECEIPT_TIMEOUT_MS = 120_000;
/** How long a fresh approval may take to show on the read endpoint. */
const VISIBLE_TIMEOUT_MS = 30_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The raw block, which keeps Base's `timestampMs`. A balanced endpoint can hand out a receipt from one node and
 * answer the block query from another that has not reached it yet (null), so this retries for a while.
 */
async function rawBlock(chain: ChainKey, client: PublicClient, n: bigint): Promise<RawBlockTime> {
  const t0 = Date.now();
  for (;;) {
    const block = (await client.request({ method: 'eth_getBlockByNumber', params: [toHex(n), false] })) as unknown as RawBlockTime | null;
    if (block) return block;
    if (Date.now() - t0 > VISIBLE_TIMEOUT_MS) throw new Error(`${chain}: block ${n} not served after ${VISIBLE_TIMEOUT_MS} ms`);
    await sleep(POLL_MS[chain]);
  }
}

/** The write half of the client: swaps, approvals and liquidity on either chain, signed by `account`. */
export function createWriter(opts: WriterOptions): GemelWriter {
  const { account } = opts;
  const now = opts.now ?? Date.now;
  const nowSec = () => Math.floor(now() / 1000);
  let deployment = opts.deployment;
  const dep = () => (deployment ??= loadDeployment('main'));
  const routeOf = (chain: ChainKey) => opts.route?.[chain] ?? SWAP_ROUTE[chain];

  const cache = new Map<ChainKey, { read: PublicClient; send: PublicClient; wallet: WalletClient }>();
  const clients = (chain: ChainKey) => {
    let c = cache.get(chain);
    if (!c) {
      const t = opts.transports?.[chain];
      const readT = t?.read ?? http(CHAINS[chain].rpcUrls.default.http[0]);
      const sendT = t?.send ?? http(sendRpcUrl(chain));
      c = {
        read: createPublicClient({ chain: CHAINS[chain], transport: readT, pollingInterval: POLL_MS[chain] }) as PublicClient,
        send: createPublicClient({ chain: CHAINS[chain], transport: sendT, pollingInterval: POLL_MS[chain] }) as PublicClient,
        wallet: createWalletClient({ account, chain: CHAINS[chain], transport: sendT }),
      };
      cache.set(chain, c);
    }
    return c;
  };

  const confirm = async (chain: ChainKey, hash: Hex) => {
    const r = await clients(chain).send.waitForTransactionReceipt({ hash, pollingInterval: POLL_MS[chain], timeout: RECEIPT_TIMEOUT_MS });
    if (r.status !== 'success') throw new TxReverted(chain, hash);
    return r;
  };

  const sendCall = async (chain: ChainKey, call: Call): Promise<Hex> => {
    const hash = await clients(chain).wallet.sendTransaction({ account, chain: CHAINS[chain], to: call.to, data: call.data });
    await confirm(chain, hash);
    return hash;
  };

  /** Waits until `isSet` holds on both endpoints, which balance across nodes that can trail by a block or two. */
  const untilVisible = async (chain: ChainKey, isSet: (c: PublicClient) => Promise<boolean>) => {
    const { read, send } = clients(chain);
    const t0 = Date.now();
    while (!((await isSet(read)) && (await isSet(send)))) {
      if (Date.now() - t0 > VISIBLE_TIMEOUT_MS) throw new Error(`${chain}: approval not visible after ${VISIBLE_TIMEOUT_MS} ms`);
      await sleep(POLL_MS[chain] * 2);
    }
  };

  let lasnaClient: PublicClient | undefined;
  const lasna = () =>
    (lasnaClient ??= createPublicClient({ chain: CHAINS.lasna, transport: opts.lasna ?? http(readRpcUrl('lasna')) }) as PublicClient);

  const resolveMinOut = async (p: SwapParams): Promise<ResolvedSwap> => {
    if (p.minOut !== undefined) return { ...p, minOut: p.minOut };
    const [base, quote] = await lasna().readContract({ address: dep().lasna.rc, abi: gemelClearingAbi, functionName: 'reserves' });
    const q = quoteFromState({ base, quote }, p);
    return { ...p, minOut: minOutFromQuote(q, p.slippageBps ?? DEFAULT_SLIPPAGE_BPS) };
  };

  const signSwap = async (p: SwapParams, nonce: number): Promise<Hex> => {
    validateSwap(p, nowSec());
    const resolved = await resolveMinOut(p);
    const t = nowSec();
    const call = swapCall(resolved, { deployment: dep(), trader: account.address, route: routeOf(p.chain), routerDeadline: t + ROUTER_TTL_SEC });
    const { send } = clients(p.chain);
    const [block, tip] = await Promise.all([send.getBlock({ blockTag: 'latest' }), send.estimateMaxPriorityFeePerGas()]);
    // Twice the base fee keeps a pre-signed swap valid through a few blocks of fee rises.
    const maxFeePerGas = (block.baseFeePerGas ?? 0n) * 2n + tip;
    return account.signTransaction({
      type: 'eip1559',
      chainId: CHAINS[p.chain].id,
      to: call.to,
      data: call.data,
      value: 0n,
      nonce,
      gas: SWAP_GAS_LIMIT,
      maxFeePerGas,
      maxPriorityFeePerGas: tip,
    });
  };

  const broadcast = async (chain: ChainKey, raw: Hex): Promise<Hex> => {
    try {
      return await clients(chain).send.sendRawTransaction({ serializedTransaction: raw });
    } catch (err) {
      if (err instanceof Error && ALREADY_KNOWN.test(err.message)) return keccak256(raw);
      throw err;
    }
  };

  const placedBy = async (chain: ChainKey, txHash: Hex, sentAtMs: number): Promise<PlacedOrder> => {
    const { send } = clients(chain);
    const receipt = await send.waitForTransactionReceipt({ hash: txHash, pollingInterval: POLL_MS[chain], timeout: RECEIPT_TIMEOUT_MS });
    if (receipt.status !== 'success') throw new SwapReverted(chain, txHash);
    const placed = orderPlacedIn(dep().chains[chain].hook, receipt.logs);
    if (!placed) throw new Error(`${chain}: ${txHash} placed no order`);
    const t = blockTimeMs(await rawBlock(chain, send, receipt.blockNumber));
    return {
      chain,
      orderId: placed.args.orderId,
      txHash,
      blockNumber: receipt.blockNumber,
      originTsMs: t.ms,
      resolutionMs: t.resolutionMs,
      sentAtMs,
    };
  };

  const sendSigned = async (chain: ChainKey, raw: Hex, sentAtMs?: number): Promise<PlacedOrder> => {
    const sent = sentAtMs ?? now();
    return placedBy(chain, await broadcast(chain, raw), sent);
  };

  const pendingNonce = (chain: ChainKey) =>
    clients(chain).send.getTransactionCount({ address: account.address, blockTag: 'pending' });

  const holdings = async (chain: ChainKey): Promise<Holdings> => {
    const { read } = clients(chain);
    const c = dep().chains[chain];
    const bal = (token: Address) => read.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] });
    const [eth, usdc, gEth] = await Promise.all([read.getBalance({ address: account.address }), bal(c.usdc), bal(c.gEth)]);
    return { eth, usdc, gEth };
  };

  return {
    address: account.address,
    signSwap,
    resolveMinOut,
    sendSigned,
    broadcast,
    placedBy,
    pendingNonce,
    holdings,

    async swap(p) {
      validateSwap(p, nowSec());
      const nonce = await pendingNonce(p.chain);
      const raw = await signSwap(p, nonce);
      return sendSigned(p.chain, raw);
    },

    async ensureApprovals(chain) {
      const c = dep().chains[chain];
      const route = routeOf(chain);
      const needs = await approvalsNeeded(clients(chain).read, {
        owner: account.address,
        route,
        router: routerAddress(route, chain),
        tokens: [c.usdc, c.gEth],
        nowSec: nowSec(),
      });
      const hashes: Hex[] = [];
      for (const need of needs) {
        hashes.push(await sendCall(chain, need));
        await untilVisible(chain, need.isSet);
      }
      return hashes;
    },

    async deposit(chain, baseAmount, quoteAmount) {
      const c = dep().chains[chain];
      const call = depositCall(c, baseAmount, quoteAmount);
      for (const [token, amount] of [[c.gEth, baseAmount], [c.usdc, quoteAmount]] as const) {
        if (amount === 0n) continue;
        const isSet = async (pc: PublicClient) =>
          (await pc.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [account.address, c.hook] })) >= amount;
        if (await isSet(clients(chain).read)) continue;
        await sendCall(chain, { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [c.hook, amount] }) });
        await untilVisible(chain, isSet);
      }
      return sendCall(chain, call);
    },

    async requestWithdraw(chain, shares, minBase, minQuote) {
      return sendCall(chain, requestWithdrawCall(dep().chains[chain], shares, minBase, minQuote));
    },

    async reclaim(chain, orderId) {
      return sendCall(chain, reclaimCall(dep().chains[chain], orderId));
    },
  };
}
