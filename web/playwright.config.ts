import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';

// The dashboard's browser suite against the API's fake example
// (service/crates/api/examples/fake.rs): the built app served same-origin with
// synthetic live data, no chain. `npm -w web run test:e2e`.
export default defineConfig({
  testDir: './e2e', workers: 1, fullyParallel: false, timeout: 30_000,
  use: { baseURL: 'http://127.0.0.1:8894', viewport: { width: 1440, height: 1000 }, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  webServer: {
    command: 'npm run build && cd service && cargo run -q -p mpamm-api --example fake -- 8894',
    env: { WEB_DIST: fileURLToPath(new URL('./dist', import.meta.url)) },
    cwd: fileURLToPath(new URL('../', import.meta.url)), url: 'http://127.0.0.1:8894/api/health', reuseExistingServer: false,
    timeout: 600_000,
  },
});
