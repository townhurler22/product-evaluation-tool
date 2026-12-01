// `pnpm e2e`: end-to-end journeys (NFR-17) and axe-core accessibility scans (NFR-07).
// By default it starts the app on an in-memory PGlite database (src/server/db/dev-pglite.ts) on port 3211 with every
// variable set here, so no .env file and no real service is used. With E2E_BASE_URL it runs against that deployment
// instead, signing in only with the demo button; admin-only steps are skipped there with a message.
import { defineConfig, devices } from '@playwright/test';
import { E2E_ENV, E2E_PORT } from './e2e/env';

const external = process.env.E2E_BASE_URL?.replace(/\/$/, '');

export default defineConfig({
  testDir: './e2e',
  testMatch: /.*\.spec\.ts$/,
  // One worker: the local server holds one in-memory database and compiles pages on first use.
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0, // NFR-18: at most one automatic retry, reported
  timeout: 120_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  use: {
    baseURL: external ?? `http://localhost:${E2E_PORT}`,
    trace: 'retain-on-failure',
    actionTimeout: 20_000,
    navigationTimeout: 90_000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } }],
  webServer: external ? undefined : {
    command: `pnpm exec next dev -p ${E2E_PORT}`,
    url: `http://localhost:${E2E_PORT}/api/healthz`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: E2E_ENV,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
