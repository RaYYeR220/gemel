import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

// Runs only against a live deployment: GEMEL_LIVE_URL=<url> pnpm exec playwright test demo.live.spec.ts
const LIVE = process.env.GEMEL_LIVE_URL;

const RPC: Record<string, string> = {
  base: process.env.GEMEL_RPC_BASE || 'https://base-sepolia-rpc.publicnode.com',
  unichain: process.env.GEMEL_RPC_UNICHAIN || 'https://sepolia.unichain.org',
  lasna: process.env.GEMEL_RPC_LASNA || 'https://lasna-rpc.rnk.dev/',
};
const EXPLORER: Record<string, string> = {
  base: 'https://sepolia.basescan.org',
  unichain: 'https://sepolia.uniscan.xyz',
  lasna: 'https://lasna.reactscan.net',
};

const BUTTONS = [
  { action: 'swap-base', label: 'Swap on Base' },
  { action: 'swap-unichain', label: 'Swap on Unichain' },
  { action: 'burst', label: 'Burst across both chains' },
  { action: 'drain-base', label: "Empty Base's gETH" },
  { action: 'control', label: 'Same swap on the plain pools' },
] as const;

const TERMINAL = /^(filled|refunded|reclaimed|stuck)$/;

/** The transaction's receipt on its chain, polled for a while: public endpoints trail by a block or two. */
async function receipt(chain: string, hash: string): Promise<{ status: string } | null> {
  for (let i = 0; i < 20; i++) {
    const res = await fetch(RPC[chain], {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionReceipt', params: [hash] }),
    });
    const body = (await res.json()) as { result?: { status: string } | null };
    if (body.result) return body.result;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

interface OrderRecord {
  chain: string;
  orderId: string;
  outcome: string;
  latencyMs?: number;
  origin: string;
  lasnaSeen?: string;
  lasnaBatch?: string;
  settle?: string;
}

test.skip(!LIVE, 'set GEMEL_LIVE_URL to run against a live deployment');

test('demo_live_eachButton', async ({ page, request }) => {
  await page.goto('/app');
  const panel = page.getByTestId('demo-panel');
  await expect(panel).toBeVisible();
  const record: Record<string, unknown>[] = [];

  for (const { action, label } of BUTTONS) {
    const cell = panel.locator(`[data-action="${action}"]`);
    const button = cell.getByRole('button');
    // The status poll answers every 5 s; wait until this button is either on or off with a reason.
    await expect
      .poll(async () => (await cell.getAttribute('data-ok')) !== null || (await cell.locator('[data-reason]').count()) > 0, { timeout: 30_000 })
      .toBe(true);
    await expect(button).toHaveText(label, { timeout: 30_000 });
    if (await button.isDisabled()) {
      record.push({ action, refused: await cell.locator('[data-reason]').getAttribute('data-reason') });
      continue;
    }

    const answered = page.waitForResponse((r) => r.url().endsWith(`/api/demo/${action}`) && r.request().method() === 'POST', {
      timeout: 60_000,
    });
    await button.click();
    const res = await answered;
    const body = await res.json();
    if (res.status() !== 200) {
      // A refusal is a correct answer (the floor, a cap, the plain pools), never a crash.
      expect([409, 429, 503], JSON.stringify(body)).toContain(res.status());
      await expect(panel.getByTestId('demo-message')).toBeVisible();
      record.push({ action, status: res.status(), body });
      continue;
    }

    const run = panel.locator(`[data-testid="demo-run"][data-action="${action}"]`).first();
    await expect(run).toBeVisible();
    const orders: OrderRecord[] = [];
    for (const o of body.orders as { chain: string; orderId: string }[]) {
      const box = run.locator(`[data-testid="demo-order"][data-chain="${o.chain}"][data-order-id="${o.orderId}"]`);
      await expect(box.getByTestId('timeline')).toHaveAttribute('data-outcome', TERMINAL, { timeout: 90_000 });
      const t = (await (await request.get(`/api/order/${o.chain}/${o.orderId}`)).json()).trace;
      orders.push({
        chain: o.chain,
        orderId: o.orderId,
        outcome: t.outcome,
        ...(t.latencyMs !== undefined ? { latencyMs: t.latencyMs } : {}),
        origin: t.originTx,
        lasnaSeen: t.seen?.lasnaTx,
        lasnaBatch: t.batch?.lasnaTx,
        settle: t.settle?.tx,
      });
    }

    // Every transaction the run shows links to its explorer and exists on its chain.
    const links = await run.locator('[data-tx]').evaluateAll((els) =>
      els.map((e) => ({ chain: e.getAttribute('data-chain')!, tx: e.getAttribute('data-tx')!, href: e.getAttribute('href')! })),
    );
    expect(links.length).toBeGreaterThan(0);
    const unique = [...new Map(links.map((l) => [`${l.chain}:${l.tx}`, l])).values()];
    for (const l of unique) {
      expect(l.href).toBe(`${EXPLORER[l.chain]}/tx/${l.tx}`);
      const r = await receipt(l.chain, l.tx);
      expect(r, `${l.chain} ${l.tx}`).not.toBeNull();
    }
    record.push({ action, note: body.note, orders, pending: body.pending, failed: body.failed, txChecked: unique.length });
  }

  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/demo-live.json', JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record, null, 2));
});
