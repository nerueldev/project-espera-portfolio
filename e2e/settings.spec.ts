import { expect, test } from '@playwright/test';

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
