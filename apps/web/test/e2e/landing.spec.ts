import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

/** The hero object has data to play: the live API answered, or the recorded batches took over. */
async function heroReady(page: Page): Promise<void> {
  await expect(page.locator('[data-hero-source]')).toHaveCount(1, { timeout: 10_000 });
  await expect(page.getByTestId('hero-price')).toHaveText(/^\d{1,3}(,\d{3})*\.\d{2}$/, { timeout: 10_000 });
}

/** A screenshot of the object: the stage it centres on, with the labels around it. */
async function objectShot(page: Page): Promise<Buffer> {
  const box = await page.locator('[data-stage]').boundingBox();
  if (!box) throw new Error('no stage');
  return page.screenshot({ clip: { x: box.x, y: Math.max(0, box.y - 40), width: box.width, height: box.height + 40 } });
}

test('landing_h1AtLeast72px_desktop', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  const px = await page.locator('h1').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(px).toBeGreaterThanOrEqual(72);
  await expect(page.locator('h1')).toContainText('One price');
});

test('landing_objectMoves', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  await heroReady(page);
  const a = await objectShot(page);
  await page.waitForTimeout(1500);
  const b = await objectShot(page);
  expect(a.equals(b)).toBe(false);
});

test('landing_reducedMotion_staticFrame', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  await heroReady(page);
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(300);
  const a = await objectShot(page);
  await page.waitForTimeout(1500);
  const b = await objectShot(page);
  expect(a.equals(b)).toBe(true);
  // the frame is a sealed batch: its number over the clasp, its price on both chains
  await expect(page.getByTestId('hero-stamp')).toContainText(/batch #\d+/);
  await expect(page.getByTestId('hero-price')).toHaveText(/^\d{1,3}(,\d{3})*\.\d{2}$/);
});

test('landing_revealFailsafe', async ({ page }) => {
  await page.addInitScript(() => {
    delete (window as { IntersectionObserver?: unknown }).IntersectionObserver;
  });
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  await page.waitForTimeout(2000);
  const opacities = await page
    .locator('[data-reveal]')
    .evaluateAll((els) => els.map((e) => getComputedStyle(e).opacity));
  expect(opacities.length).toBeGreaterThanOrEqual(4);
  for (const o of opacities) expect(o).toBe('1');
});

test('landing_mobile_noHorizontalScroll', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto('/');
  await heroReady(page);
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll).toBeLessThanOrEqual(client);
});

test('landing_noTableAboveFold', async ({ page }) => {
  for (const size of [DESKTOP, { width: 1920, height: 1080 }, PHONE]) {
    await page.setViewportSize(size);
    await page.goto('/');
    const tops = await page.locator('table').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
    for (const t of tops) expect(t).toBeGreaterThanOrEqual(size.height);
  }
});

test('landing_proofLine_liveNumbers', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  const line = page.getByTestId('proof-line');
  await expect(line).toContainText('Live on Reactive Lasna · Base Sepolia · Unichain Sepolia');
  await expect(page.getByTestId('proof-batch')).toHaveText(/^batch #\d+$/, { timeout: 10_000 });
  await expect(page.getByTestId('proof-median')).toHaveText(/^median \d+\.\d s on Base, \d+\.\d s on Unichain$/);
  await expect(line).not.toContainText('—');
});

test('landing_noSimulatedData', async () => {
  const root = fileURLToPath(new URL('../../.next', import.meta.url));
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === 'cache') continue;
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.size < 20_000_000 && /\.(js|html|json|rsc|txt|body|css)$/.test(name)) {
        if (readFileSync(p, 'utf8').includes('SIMULATED PREVIEW')) hits.push(p);
      }
    }
  };
  walk(root);
  expect(hits).toEqual([]);
});
