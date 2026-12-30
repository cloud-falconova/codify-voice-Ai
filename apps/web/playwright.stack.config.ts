import { defineConfig, devices } from '@playwright/test';

/** Runs against the full docker compose stack (web, API, worker, Postgres, Redis, Mailpit). */
export default defineConfig({
  testDir: 'tests/e2e-stack',
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  reporter: [['list']],
  use: {
    baseURL: process.env.STACK_WEB_URL ?? 'http://localhost:3000',
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
});
