import { expect, test, type Page, type Route } from '@playwright/test';

test('a number setting keeps what was typed and saves it once', async ({ page }) => {
  await page.goto('/#/settings/chat');
  const field = page.getByLabel('답변 제한 시간');
  await expect(field).toBeVisible();
  const saves: number[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().endsWith('/api/agents/settings')) saves.push(request.postDataJSON().runTimeoutSec);
  });
  await field.press('ControlOrMeta+a');
  await field.pressSequentially('600');
  await expect(field).toHaveValue('600');
  await field.press('Enter');
  await expect.poll(() => saves).toEqual([600]);
  await page.reload();
  await expect(page.getByLabel('답변 제한 시간')).toHaveValue('600');
});

test('the status poll does not wipe unsaved AI settings', async ({ page }) => {
  await page.goto('/#/settings/ai/claude');
  const tone = page.locator('label').filter({ has: page.getByText('말투', { exact: true }) }).locator('textarea');
  await expect(tone).toBeVisible();
  await tone.fill('아직 저장하지 않은 말투');
  const polled = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/agents');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await (await polled).finished();
  await page.waitForTimeout(300);
  await expect(tone).toHaveValue('아직 저장하지 않은 말투');
});

test('a memory added on the "In use" tab shows up there', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('espera_language', 'en'));
  const text = `E2E memory ${Date.now().toString(36)}`;
  await page.goto('/#/memory');
  await page.getByRole('button', { name: 'In use' }).or(page.getByRole('tab', { name: 'In use' })).first().click();
  await page.waitForTimeout(600);
  await page.getByRole('button', { name: 'Add memory' }).first().click();
  await page.getByRole('dialog').locator('textarea').fill(text);
  await page.getByRole('dialog').locator('button[form="memory-create-form"]').click();
  await expect(page.getByText('Memory added.')).toBeVisible();
  await expect(page.getByRole('main').getByText(text)).toBeVisible();
});

/** Fakes the signed-in session and the deletion, so no account or stored data is ever touched. */
async function fakeAccount(page: Page, answers: Array<() => Parameters<Route['fulfill']>[0] | 'abort'>) {
  const state = { signedIn: true, deletions: 0 };
  await page.route('**/api/auth/me', (route) => route.fulfill({
    json: {
      authenticated: state.signedIn, required: true, configured: true,
      user: state.signedIn ? { id: 'user_delete_test', name: 'Delete Test' } : null,
    },
  }));
  await page.route('**/api/auth/account', async (route) => {
    const answer = answers[state.deletions]?.() ?? { status: 500, json: {} };
    state.deletions += 1;
    if (answer === 'abort') await route.abort();
    else {
      if (answer?.status === 200) state.signedIn = false;
      await route.fulfill(answer);
    }
  });
  return state;
}

test('deleting the account takes the typed word, and backing out changes nothing', async ({ page }) => {
  const state = await fakeAccount(page, []);
  await page.goto('/#/settings');
  const row = page.getByRole('button', { name: '계정 삭제' });
  await row.press('Enter');
  const dialog = page.getByRole('dialog', { name: '계정과 데이터를 삭제할까요?' });
  const confirm = dialog.getByRole('button', { name: '계정 삭제' });
  const word = dialog.getByRole('textbox');
  await expect(dialog.getByText('에이전트 서버에 있는 파일과 CLI 기록')).toBeVisible();
  await expect(confirm).toBeDisabled();
  await word.press('Enter');
  await word.fill('삭');
  await word.press('Enter');
  await expect(confirm).toBeDisabled();
  await word.fill('삭제');
  await expect(confirm).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(row).toBeFocused();

  await row.click();
  await expect(word).toHaveValue('');
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('button', { name: '취소' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Delete Test')).toBeVisible();
  expect(state.deletions).toBe(0);
});

test('a failed deletion keeps the account and can be tried again', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('espera_language', 'en');
    localStorage.setItem('espera_theme', 'dark');
    localStorage.setItem('espera_reply_style', 'parallel');
  });
  const state = await fakeAccount(page, [
    () => ({ status: 503, json: { error: 'account_cleanup_failed', message: 'x' } }),
    () => 'abort',
    () => ({ status: 200, json: { ok: true } }),
  ]);
  await page.goto('/#/settings');
  await page.getByRole('button', { name: 'Delete account' }).click();
  const dialog = page.getByRole('dialog', { name: 'Delete your account and data?' });
  const word = dialog.getByRole('textbox');
  const confirm = dialog.getByRole('button', { name: 'Delete account' });
  await word.fill('DELETE');
  await confirm.click();
  await expect(dialog.getByRole('alert')).toContainText('your account is still here');
  await expect(word).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem('espera_reply_style'))).toBe('parallel');

  await confirm.click();
  await expect(dialog.getByRole('alert')).toContainText('could not confirm');

  await word.press('Enter');
  await expect(page.getByText('Welcome to Espera')).toBeVisible();
  expect(state.deletions).toBe(3);
  expect(await page.evaluate(() => Object.keys(localStorage).sort())).toEqual(['espera_language', 'espera_theme']);
  await page.reload();
  await expect(page.getByText('Welcome to Espera')).toBeVisible();
});

test('a slow deletion cannot be sent twice or closed halfway', async ({ page }) => {
  const state = await fakeAccount(page, []);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let sent = 0;
  await page.route('**/api/auth/account', async (route) => {
    sent += 1;
    await held;
    state.signedIn = false;
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto('/#/settings');
  await page.getByRole('button', { name: '계정 삭제' }).click();
  const dialog = page.getByRole('dialog', { name: '계정과 데이터를 삭제할까요?' });
  await dialog.getByRole('textbox').fill('삭제');
  await dialog.getByRole('button', { name: '계정 삭제' }).click();
  await expect(dialog.getByRole('button', { name: '삭제하는 중…' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await dialog.getByRole('button', { name: '닫기' }).click();
  await expect(dialog).toBeVisible();
  release();
  await expect(page.getByRole('navigation', { name: '메뉴' })).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  expect(sent).toBe(1);
});
