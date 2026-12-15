import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './demo-e2e',
  use: { ...devices['Desktop Chrome'], baseURL: 'http://127.0.0.1:4173', trace: 'retain-on-failure' },
  reporter: 'list',
  webServer: {
    command: 'npm run preview:demo',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: false,
  },
});
