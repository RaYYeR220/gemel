import { expect, test, type Page } from '@playwright/test';

interface Status {
  configured: boolean;
  signer: string;
  buttons: Record<string, Record<string, unknown>>;
  limits: Record<string, unknown>;
  asOfMs: number;
  stale: boolean;
  staleSinceMs?: number;
  checksUnavailable?: boolean;
}

/** The panel's status as the server would answer it with a configured signer, with `patch` applied. */
function demoStatus(patch: (s: Status) => void = () => {}): Status {
  const s: Status = {
    configured: true,
    signer: '0x7F07B543dddB2301dfb4EeF7c061aaCAC6564E67',
    buttons: {
      'swap-base': { ok: true, side: 'sell' },
      'swap-unichain': { ok: true, side: 'buy' },
      burst: { ok: true, buyChain: 'base' },
      'drain-base': { ok: true, overCap: true, limitedBy: 'cap', needUsdc: '8211000' },
      control: { ok: false, reason: 'not-deployed', note: 'plain pools are deployed; the demo does not drive them yet' },
    },
    limits: { perMinute: 6, perDay: 30, perDayOrders: 20, dailyCap: 60, capUsdc: '6000000' },
    asOfMs: Date.now(),
    stale: false,
  };
  patch(s);
  return s;
}

async function serveStatus(page: Page, patch?: (s: Status) => void) {
  await page.route('**/api/demo', (route) => route.fulfill({ json: demoStatus(patch) }));
}

const LABELS = ['Swap on Base', 'Swap on Unichain', 'Burst across both chains', "Empty Base's gETH", 'Same swap on the plain pools'];

test('demo_panel_fiveButtonsAndControlOff', async ({ page }) => {
  await serveStatus(page);
  await page.goto('/app');
  const panel = page.getByTestId('demo-panel');
  await expect(panel.getByRole('button')).toHaveText(LABELS);
  await expect(panel.getByRole('button', { name: 'Same swap on the plain pools' })).toBeDisabled();
  const recorded = panel.locator('[data-action="control"]').getByTestId('demo-control-recorded');
  await expect(recorded).toContainText('Recorded live on testnet');
  await expect(recorded.getByRole('link', { name: 'see the side-by-side' })).toHaveAttribute('href', '#plain-pools');
  await expect(page.locator('#plain-pools')).toBeAttached();
  await expect(panel.getByRole('button', { name: 'Swap on Base' })).toBeEnabled();
  await expect(panel.locator('[data-action="swap-base"]')).toContainText('Sells 0.00012 gETH');
  await expect(panel.locator('[data-action="drain-base"]')).toContainText('over the demo');
  await expect(panel).toContainText('20 orders a day per visitor');
  // The per-server order count is shown only after a click, from its answer.
  await expect(panel).not.toContainText('demo orders left today');
  await expect(panel.getByTestId('demo-stale')).toHaveCount(0);
});

test('demo_panel_guardReasonDisables', async ({ page }) => {
  await serveStatus(page, (s) => {
    for (const a of ['swap-base', 'swap-unichain', 'burst', 'drain-base']) s.buttons[a] = { ok: false, reason: 'rc-balance' };
  });
  await page.goto('/app');
  const cell = page.locator('[data-action="swap-base"]');
  await expect(cell.getByRole('button')).toBeDisabled();
  await expect(cell.locator('[data-reason="rc-balance"]')).toContainText('lREACT floor');
});

test('demo_panel_clickRendersTimeline', async ({ page }) => {
  await serveStatus(page);
  // A recorded fill stands in for the order the click places.
  await page.route('**/api/demo/swap-base', (route) =>
    route.fulfill({
      json: {
        action: 'swap-base',
        orders: [
          {
            chain: 'base',
            orderId: '3',
            txHash: '0xbcce59171f798d6560be2a3f8fa1230951fb599ee8ee797dbe344672fcfa3c47',
            originTsMs: 1796282199200,
            side: 'buy',
            amountIn: '200000',
          },
        ],
        pending: [{ chain: 'base', txHash: `0x${'ee'.repeat(32)}` }],
        budget: { ordersToday: 13, dailyCap: 60 },
      },
    }),
  );
  await page.goto('/app');
  await page.getByRole('button', { name: 'Swap on Base' }).click();
  const run = page.locator('[data-testid="demo-run"][data-action="swap-base"]');
  await expect(run).toBeVisible();
  const timeline = run.getByTestId('timeline');
  await expect(timeline).toHaveAttribute('data-outcome', 'filled');
  await expect(timeline).toContainText('Seen on Reactive Lasna');
  expect(await run.locator('[data-tx]').count()).toBeGreaterThanOrEqual(3);
  const pending = run.locator('[data-testid="demo-txs"][data-label="Sent, no receipt yet"]');
  await expect(pending.locator(`[data-tx="0x${'ee'.repeat(32)}"]`)).toHaveAttribute('href', `https://sepolia.basescan.org/tx/0x${'ee'.repeat(32)}`);
  await expect(run).toContainText('This server has sent 13 of its 60 demo orders today');
});

test('demo_panel_limitAndDrainMessages', async ({ page }) => {
  await serveStatus(page);
  await page.route('**/api/demo/swap-unichain', (route) =>
    route.fulfill({ status: 429, headers: { 'Retry-After': '42' }, json: { error: 'rate-limited', reason: 'ip-minute', retryAfterSec: 42 } }),
  );
  await page.route('**/api/demo/drain-base', (route) =>
    route.fulfill({
      status: 409,
      json: {
        error: 'drain-over-cap',
        needUsdc: '8211000',
        capUsdc: '6000000',
        signerUsdc: '1096646',
        custody: { base: { gEth: '5422160000000000', usdc: '11655834' }, unichain: { gEth: '6832010000000000', usdc: '9129478' } },
        baseShareBps: 4424,
        watermarkBps: 2500,
        lastMove: {
          asset: 'gETH',
          id: '7',
          fromChain: 'unichain',
          toChain: 'base',
          amount: '2000000000000000',
          requestedLasnaBlock: '9900000',
          outTx: `0x${'ab'.repeat(32)}`,
          inTx: `0x${'cd'.repeat(32)}`,
          status: 'in',
        },
      },
    }),
  );
  await page.goto('/app');
  await page.getByRole('button', { name: 'Swap on Unichain' }).click();
  const msg = page.getByTestId('demo-message');
  await expect(msg).toHaveAttribute('data-kind', 'limit');
  await expect(msg).toContainText('Try again in 42 s');

  await page.getByRole('button', { name: "Empty Base's gETH" }).click();
  await expect(msg).toHaveAttribute('data-kind', 'drain');
  await expect(msg).toContainText('8.21 USDC');
  await expect(msg).toContainText('44.2%');
  await expect(msg.locator(`[data-tx="0x${'ab'.repeat(32)}"]`)).toHaveAttribute('href', `https://sepolia.uniscan.xyz/tx/0x${'ab'.repeat(32)}`);
  await expect(msg.locator(`[data-tx="0x${'cd'.repeat(32)}"]`)).toHaveAttribute('href', `https://sepolia.basescan.org/tx/0x${'cd'.repeat(32)}`);
});

test('demo_panel_staleChecks', async ({ page }) => {
  await serveStatus(page, (s) => {
    s.stale = true;
    s.staleSinceMs = Date.now() - 60_000;
  });
  await page.goto('/app');
  await expect(page.getByTestId('demo-stale')).toContainText('Checks stale since');
});

test('demo_panel_revertShowsItsTx', async ({ page }) => {
  await serveStatus(page);
  await page.route('**/api/demo/swap-base', (route) =>
    route.fulfill({ status: 502, json: { error: 'send-failed', chain: 'base', txHash: `0x${'ff'.repeat(32)}` } }),
  );
  await page.goto('/app');
  await page.getByRole('button', { name: 'Swap on Base' }).click();
  const msg = page.getByTestId('demo-message');
  await expect(msg).toContainText('without placing an order');
  await expect(msg.locator(`[data-tx="0x${'ff'.repeat(32)}"]`)).toHaveAttribute('href', `https://sepolia.basescan.org/tx/0x${'ff'.repeat(32)}`);
});

test('demo_panel_checksUnavailable', async ({ page }) => {
  await serveStatus(page, (s) => {
    s.checksUnavailable = true;
    for (const a of ['swap-base', 'swap-unichain', 'burst', 'drain-base']) s.buttons[a] = { ok: false, reason: 'stale' };
  });
  await page.goto('/app');
  await expect(page.getByTestId('demo-unavailable')).toContainText('Checks unavailable');
  await expect(page.getByTestId('demo-stale')).toHaveCount(0);
});

test('demo_panel_unansweredBroadcastShowsItsTx', async ({ page }) => {
  await serveStatus(page);
  await page.route('**/api/demo/swap-unichain', (route) =>
    route.fulfill({ status: 502, json: { error: 'send-unknown', chain: 'unichain', txHash: `0x${'aa'.repeat(32)}` } }),
  );
  await page.goto('/app');
  await page.getByRole('button', { name: 'Swap on Unichain' }).click();
  const msg = page.getByTestId('demo-message');
  await expect(msg).toContainText('may still land');
  await expect(msg.locator(`[data-tx="0x${'aa'.repeat(32)}"]`)).toHaveAttribute('href', `https://sepolia.uniscan.xyz/tx/0x${'aa'.repeat(32)}`);
});

test('demo_panel_offWithoutSigner', async ({ page }) => {
  // The fixture server has no demo key: the real status route says so, and nothing is clickable.
  await page.goto('/app');
  const cell = page.locator('[data-action="swap-base"]');
  await expect(cell.locator('[data-reason="not-configured"]')).toBeVisible();
  await expect(cell.getByRole('button')).toBeDisabled();
});
