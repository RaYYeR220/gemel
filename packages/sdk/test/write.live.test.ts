// Live: one 0.1 USDC market buy per chain from the bench key, through each chain's swap route, then waits for the
// clearing to fill it. Runs only with GEMEL_LIVE=1 and GEMEL_BENCH_KEY set.
import { describe, expect, it } from 'vitest';
import { createPublicClient, formatEther, getAddress, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CHAINS,
  REACTIVE_SYSTEM,
  createWriter,
  gemelHookAbi,
  loadDeployment,
  orderPlacedIn,
  payableAbi,
  type ChainKey,
} from '../src/index.ts';

const live = process.env.GEMEL_LIVE === '1';
const RC_FLOOR = 3n * 10n ** 18n;
const STATUS_FILLED = 2;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!live)('live write path', () => {
  it('live_swap_placesOrderOnBoth', async () => {
    const key = process.env.GEMEL_BENCH_KEY;
    if (!key) throw new Error('set GEMEL_BENCH_KEY');
    const account = privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as Hex);
    const deployment = loadDeployment('main');

    // Fills stop for everyone if the clearing contract runs dry; never spend it below the floor.
    const lasna = createPublicClient({ chain: CHAINS.lasna, transport: http() });
    const rcBalance = await lasna.getBalance({ address: deployment.lasna.rc });
    const debt = await lasna.readContract({ address: REACTIVE_SYSTEM, abi: payableAbi, functionName: 'debt', args: [deployment.lasna.rc] });
    expect(debt, 'clearing contract system debt').toBe(0n);
    expect(rcBalance > RC_FLOOR, `clearing contract holds ${formatEther(rcBalance)} lREACT`).toBe(true);

    const writer = createWriter({ account, deployment });
    for (const chain of ['base', 'unichain'] as ChainKey[]) {
      const c = deployment.chains[chain];
      const read = createPublicClient({ chain: CHAINS[chain], transport: http() });
      const approvals = await writer.ensureApprovals(chain);
      const next = await read.readContract({ address: c.hook, abi: gemelHookAbi, functionName: 'nextOrderId' });

      const placed = await writer.swap({ chain, side: 'buy', amountIn: 100_000n, slippageBps: 50 });
      expect(placed.orderId > next - 1n).toBe(true);
      expect(placed.resolutionMs).toBe(chain === 'base' ? 200 : 1000);
      const receipt = await read.waitForTransactionReceipt({ hash: placed.txHash });
      const event = orderPlacedIn(c.hook, receipt.logs);
      expect(event?.args.orderId).toBe(placed.orderId);
      expect(getAddress(event!.args.recipient)).toBe(account.address);

      // The fill comes from the clearing contract a few seconds later.
      const t0 = Date.now();
      let status = 1;
      while (status !== STATUS_FILLED && Date.now() - t0 < 90_000) {
        await sleep(1000);
        status = (await read.readContract({ address: c.hook, abi: gemelHookAbi, functionName: 'orders', args: [placed.orderId] })).status;
      }
      console.log(
        JSON.stringify({ chain, orderId: placed.orderId.toString(), txHash: placed.txHash, block: placed.blockNumber.toString(), originTsMs: placed.originTsMs, sendToBlockMs: placed.originTsMs - placed.sentAtMs, approvals, status, filledWithinMs: Date.now() - t0 }),
      );
      expect(status).toBe(STATUS_FILLED);
    }
  }, 600_000);
});
