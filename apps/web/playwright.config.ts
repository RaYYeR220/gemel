import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.GEMEL_E2E_PORT ?? 3107);
/** A live deployment (or a local `next start` with a demo key): only the live specs run, against it. */
const LIVE = process.env.GEMEL_LIVE_URL;

// By default: a production build (`next build` first) served from the recorded fixtures.
export default defineConfig({
  testDir: 'test/e2e',
  timeout: LIVE ? 600_000 : 30_000,
  workers: 1,
  reporter: [['list']],
  ...(LIVE ? { testMatch: '**/*.live.spec.ts' } : { testIgnore: '**/*.live.spec.ts' }),
  use: { ...devices['Desktop Chrome'], baseURL: LIVE ?? `http://127.0.0.1:${PORT}` },
  ...(LIVE
    ? {}
    : {
        webServer: {
          command: `pnpm exec next start -p ${PORT}`,
          url: `http://127.0.0.1:${PORT}/api/state`,
          env: { GEMEL_FIXTURES: '1' },
          reuseExistingServer: false,
          timeout: 90_000,
        },
      }),
});
