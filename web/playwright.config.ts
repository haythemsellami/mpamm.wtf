import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const dist = fileURLToPath(new URL('./dist', import.meta.url));
const seen = [{ name: 'pamm-tour-v2-dismissed', value: '1' }];

// The dashboard's browser suite against the API's fake example
// (service/crates/api/examples/fake.rs): the built app served same-origin with
// synthetic live data, no chain. `bun run --cwd web test:e2e`. A second fake
// serves every frame at revision 1, as a service does once a proposal was
// replaced; the suite opens it by its origin (REVISION_1_ORIGIN).
export default defineConfig({
  testDir: './e2e',
  workers: 1,
  fullyParallel: false,
  timeout: 30_000,
  use: {
    baseURL: 'http://127.0.0.1:8894',
    // The welcome tour covers the page until it is closed; tour.spec.ts starts without this.
    storageState: {
      cookies: [],
      origins: ['http://127.0.0.1:8894', 'http://127.0.0.1:8895'].map((origin) => ({ origin, localStorage: seen })),
    },
    viewport: { width: 1440, height: 1000 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'bun run build && cd service && cargo run -q -p mpamm-api --example fake -- 8894',
      env: { WEB_DIST: dist },
      cwd: repo,
      url: 'http://127.0.0.1:8894/api/health',
      reuseExistingServer: false,
      timeout: 600_000,
    },
    {
      command: 'cd service && cargo run -q -p mpamm-api --example fake -- 8895',
      env: { WEB_DIST: dist, QUOTE_REVISION: '1' },
      cwd: repo,
      url: 'http://127.0.0.1:8895/api/health',
      reuseExistingServer: false,
      timeout: 600_000,
    },
  ],
});
