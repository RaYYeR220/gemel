import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

/** A recorded fixture as the API would send it: "123n" strings become "123". */
function fixtureDTO<T = Record<string, unknown>>(name: string): T {
  const path = fileURLToPath(new URL(`../fixtures/${name}.json`, import.meta.url));
  const file = JSON.parse(readFileSync(path, 'utf8'), (_k, v) => (typeof v === 'string' && /^-?\d+n$/.test(v) ? v.slice(0, -1) : v));
  return file.value as T;
}

interface StateBody {
  rc: { balance: string };
  chains: Record<'base' | 'unichain', { lastBatchId: string }>;
}

/** Serves `/api/state` from the fixture server with `patch` applied to the body. */
async function patchState(page: Page, patch: (s: StateBody) => void): Promise<void> {
  await page.route('**/api/state', async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as StateBody;
    patch(body);
    await route.fulfill({ response: res, json: body });
  });
}

/** Answers `/api/order/<chain>/<id>` with a recorded trace (the synthetic ids sit above the fixture order count). */
async function serveOrder(page: Page, name: string): Promise<{ chain: string; orderId: string }> {
  const trace = fixtureDTO<{ chain: string; orderId: string }>(name);
  await page.route(`**/api/order/${trace.chain}/${trace.orderId}`, (route) =>
    route.fulfill({ json: { trace, asOfMs: Date.now(), stale: false } }),
  );
  return trace;
}

const rows = (page: Page) => page.locator('[data-testid="batch-row"]');

test('app_rendersBatchRail', async ({ page }) => {
  const fixtureIds = fixtureDTO<{ batchId: string }[]>('batches').map((b) => b.batchId);
  await page.goto('/app');
  await expect(rows(page)).toHaveCount(fixtureIds.length);
  const ids = await rows(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-batch-id')));
  expect(ids).toEqual([...fixtureIds].sort((a, b) => Number(b) - Number(a)));
  for (const row of await rows(page).all()) {
    await expect(row.locator('[data-price]')).toHaveText(/^\d{1,3}(,\d{3})*\.\d{2}$/);
    await expect(row.locator('[data-col="base"]')).toHaveCount(1);
    await expect(row.locator('[data-col="unichain"]')).toHaveCount(1);
  }
});

test('app_priceTwice_matchBadge', async ({ page, browser }) => {
  await page.goto('/app');
  await expect(page.getByTestId('price-match')).toBeVisible();
  await expect(page.getByTestId('price-match')).toContainText('match');

  const other = await browser.newPage();
  await patchState(other, (s) => {
    s.chains.unichain.lastBatchId = String(Number(s.chains.base.lastBatchId) - 1);
  });
  await other.goto('/app');
  const base = other.getByTestId('price-pane-base');
  const uni = other.getByTestId('price-pane-unichain');
  await expect(base).toContainText('#6');
  await expect(uni).toContainText('#5');
  await expect(other.getByTestId('price-match')).toHaveCount(0);
  await other.close();
});

test('timeline_refundAndStuckStates', async ({ page }) => {
  const refunded = await serveOrder(page, 'order-refunded');
  const stuck = await serveOrder(page, 'order-stuck');
  const pending = await serveOrder(page, 'order-pending');

  await page.goto(`/app?order=${refunded.chain}-${refunded.orderId}`);
  const timeline = page.getByTestId('timeline');
  await expect(timeline).toHaveAttribute('data-outcome', 'refunded');
  await expect(timeline).toContainText('Refunded');
  await expect(timeline).toContainText('input went back in full');
  await expect(page.locator('[data-spinner]')).toHaveCount(0);

  await page.goto(`/app?order=${stuck.chain}-${stuck.orderId}`);
  await expect(timeline).toHaveAttribute('data-outcome', 'stuck');
  await expect(timeline).toContainText('Stuck');
  await expect(timeline).toContainText('reclaimable');
  await expect(page.locator('[data-spinner]')).toHaveCount(0);

  // The recorded pending order was placed long before this run: past a minute it stops spinning and says why.
  await page.goto(`/app?order=${pending.chain}-${pending.orderId}`);
  await expect(timeline).toHaveAttribute('data-outcome', 'pending');
  await expect(timeline).toContainText('still waiting — market orders refund after 30 s');
  await expect(page.locator('[data-spinner]')).toHaveCount(0);
});

test('app_showsServiceBanner', async ({ page }) => {
  await page.goto('/app');
  await expect(rows(page).first()).toBeVisible();
  await expect(page.getByTestId('service-banner')).toHaveCount(0);

  await patchState(page, (s) => {
    s.rc.balance = '2000000000000000000';
  });
  await page.reload();
  const banner = page.getByTestId('service-banner');
  await expect(banner).toBeVisible();
  await expect(banner.locator('[data-reason="rc-balance"]')).toContainText('2.00 lREACT');
});

test('app_everyTxHasExplorerLink', async ({ page }) => {
  await page.goto('/app?order=base-3');
  await expect(rows(page).first()).toBeVisible();
  await expect(page.getByTestId('timeline')).toHaveAttribute('data-outcome', 'filled');
  const links = await page.locator('[data-tx]').evaluateAll((els) =>
    els.map((e) => ({ tag: e.tagName, chain: e.getAttribute('data-chain'), tx: e.getAttribute('data-tx'), href: e.getAttribute('href') })),
  );
  expect(links.length).toBeGreaterThan(10);
  const host: Record<string, string> = {
    lasna: 'https://lasna.reactscan.net',
    base: 'https://sepolia.basescan.org',
    unichain: 'https://sepolia.uniscan.xyz',
  };
  for (const l of links) {
    expect(l.tag, JSON.stringify(l)).toBe('A');
    expect(host[l.chain ?? ''], JSON.stringify(l)).toBeDefined();
    expect(l.href, JSON.stringify(l)).toMatch(new RegExp(`^${host[l.chain!].replace(/\./g, '\\.')}/tx/0x[0-9a-fA-F]{64}$`));
    expect(l.href?.endsWith(l.tx!)).toBe(true);
  }
  const addrs = await page.locator('[data-addr]').evaluateAll((els) => els.map((e) => ({ tag: e.tagName, href: e.getAttribute('href') })));
  expect(addrs.length).toBeGreaterThan(0);
  for (const a of addrs) {
    expect(a.tag).toBe('A');
    expect(a.href).toMatch(/^https:\/\/(lasna\.reactscan\.net|sepolia\.basescan\.org|sepolia\.uniscan\.xyz)\/address\/0x[0-9a-fA-F]{40}$/);
  }
});

test('app_mobile_noHorizontalScroll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app?order=base-3');
  await expect(rows(page).first()).toBeVisible();
  await expect(page.getByTestId('timeline')).toBeVisible();
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

test('app_plainPoolSlice_bestCaseCaveatAndLinks', async ({ page }) => {
  await page.goto('/app');
  const slice = page.getByTestId('control-slice');
  await expect(slice).toContainText('Same trades on two plain pools, recorded live');
  await expect(page.getByTestId('control-slice-caveat')).toContainText("Gemel's best case");
  await expect(page.getByTestId('control-slice-caveat')).toContainText('did not clear together and are excluded');
  await expect(slice).toContainText('not a comparison of LP returns');
  await expect(slice.locator('a[data-tx]')).toHaveCount(6);
  await expect(slice.locator('a[data-addr][data-chain="unichain"]')).toHaveCount(1);
  await expect(slice.locator('a[data-addr][data-chain="base"]')).toHaveCount(1);
  await expect(page.getByTestId('control-slice-not-measured')).toHaveCount(0);
});
