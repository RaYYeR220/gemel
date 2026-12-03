import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.GEMEL_E2E_PORT ?? 3107);

// Runs against a production build (`next build` first) served from the recorded fixtures.
export default defineConfig({
  testDir: 'test/e2e',
  timeout: 30_000,
  workers: 1,
  reporter: [['list']],
  use: { ...devices['Desktop Chrome'], baseURL: `http://127.0.0.1:${PORT}` },
  webServer: {
    command: `pnpm exec next start -p ${PORT}`,
    url: `http://127.0.0.1:${PORT}/api/state`,
    env: { GEMEL_FIXTURES: '1' },
    reuseExistingServer: false,
    timeout: 90_000,
  },
});
