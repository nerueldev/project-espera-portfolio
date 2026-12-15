import { chromium, expect } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const dist = resolve('packages/client/dist-demo');
const folder = 'https://demo.invalid/project-espera/';
const file = pathToFileURL(resolve('release/Project-Espera.html')).href;
const entries = await readdir(dist);
expect(entries.sort()).toEqual(['NOTICES.txt', 'assets', 'favicon.svg', 'index.html', 'theme-init.js'].sort());
expect(await readFile(resolve(dist, 'NOTICES.txt'), 'utf8')).toContain('pretendard ');
const browser = await chromium.launch();
try {
  for (const url of [file, folder]) {
    const local = url === file;
    const page = await browser.newPage({ offline: local, serviceWorkers: 'block' });
    const errors = [];
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text().slice(0, 180)); });
    page.on('pageerror', error => errors.push(error.message));
    page.on('websocket', ws => errors.push(ws.url()));
    page.on('request', request => {
      if (local ? request.url().split('#')[0] !== file : !request.url().startsWith(folder)) errors.push(request.url());
    });
    if (!local) {
      // Only serve the exact web export below a non-root base. No upstream traffic.
      await page.route('**/*', async route => {
        const target = route.request().url();
        const name = target.slice(folder.length).split(/[?#]/)[0] || 'index.html';
        if (!target.startsWith(folder) || !/^(assets\/)?[\w.-]+$/.test(name) || name.includes('..')) {
          errors.push(target);
          return route.abort();
        }
        return route.fulfill({ path: resolve(dist, name) });
      });
    }
    try {
      await page.goto(url);
      const button = name => page.getByRole('button', { name, exact: true });
      await expect(button('체험 가이드')).toBeVisible();
      await button('체험 가이드').click();
      await button('지휘 체험하기').click();
      const open = page.getByRole('link', { name: '작업 열기' });
      await expect(open).toBeVisible();
      const job = await open.getAttribute('href');
      await page.reload();
      await expect(open).toHaveAttribute('href', job);
      await open.click();
      await button('허용').click();
      await expect(button('허용')).toBeHidden();
      await page.getByRole('link', { name: '대화로 돌아가기' }).click();
      await expect(page.getByText(/최종 보고 · 빠른 일정 등록/).first()).toBeVisible({ timeout: 10000 });
      await button('데모 초기화').click();
      await page.getByRole('alertdialog').getByRole('button', { name: '초기화' }).click();
      await expect(button('기억 데모 시작')).toBeVisible();
      await expect(page.locator('a[href^="#/rooms/"]')).toHaveCount(0);
      await expect(page).toHaveURL(url + '#/rooms');
      expect(errors).toEqual([]);
      console.log(local ? 'PASS offline file' : 'PASS hosted subdirectory');
    } finally {
      if (errors.length) console.error(errors.slice(0, 4));
      await page.close();
    }
  }
} finally {
  await browser.close();
}
