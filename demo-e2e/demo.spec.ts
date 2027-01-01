import { test, expect, type Page } from '@playwright/test';

const violations = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  violations.set(page, errors);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/') || url.origin !== 'http://127.0.0.1:4173') errors.push(req.url());
  });
  page.on('websocket', ws => errors.push(ws.url()));
  await page.goto('/');
  await expect(page.getByRole('region', { name: '체험 모드' })).toBeVisible();
});
test.afterEach(({ page }) => { expect(violations.get(page)).toEqual([]); });

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('keyboard navigation stays in room settings and returns to its trigger', async ({ page }) => {
  await button(page, '기억 데모 시작').click();
  const trigger = button(page, '대화 설정');
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: '대화 설정' });
  await expect(dialog).toBeVisible();
  const controls = dialog.locator('button:enabled:visible, input:enabled:visible, select:enabled:visible, textarea:enabled:visible, a[href]:visible');
  await controls.first().focus();
  await page.keyboard.press('Shift+Tab');
  await expect(controls.last()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(controls.first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('small phone supports dark mode and reduced motion through approval', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const checkWidth = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  };
  for (const name of ['토론 데모 시작', '기억 데모 시작', '지휘 데모 시작']) {
    const start = button(page, name);
    await start.scrollIntoViewIfNeeded();
    await expect(start).toBeInViewport({ ratio: 0.95 });
  }
  await checkWidth();
  await button(page, '지휘 데모 시작').click();
  const open = page.getByRole('link', { name: '작업 열기' });
  await expect(open).toBeVisible();
  await checkWidth();
  await open.click();
  await expect(button(page, '허용')).toBeVisible();
  await expect(button(page, '거부')).toBeVisible();
  await checkWidth();
  await button(page, '허용').click();
  await expect(button(page, '허용')).toBeHidden();
  await page.getByRole('link', { name: '대화로 돌아가기' }).click();
  await expect(page.getByText(/최종 보고/).first()).toBeVisible({ timeout: 9000 });
});

test('delegate, resume the same approval after reload, and return to the conductor', async ({ page }) => {
  await button(page, '지휘 데모 시작').click();
  await expect(page).toHaveURL(/#\/rooms\//);
  const room = page.url();
  const open = page.getByRole('link', { name: '작업 열기' });
  await expect(open).toBeVisible();
  const work = await open.getAttribute('href');
  await page.reload();
  await expect(open).toHaveAttribute('href', work!);
  await open.click();
  await button(page, '허용').click();
  await expect(button(page, '허용')).toBeHidden();
  await page.getByRole('link', { name: '대화로 돌아가기' }).click();
  await expect(page).toHaveURL(room);
  await expect(button(page, '중지')).toBeHidden({ timeout: 9000 });
  await expect(page.getByText(/최종 보고/).first()).toBeVisible();
  await page.reload();
  await expect(open).toHaveCount(1);
  await expect(button(page, '중지')).toBeHidden();
});

test('mobile debate stops, survives reload, and resets only demo data', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.setItem('unrelated', 'keep'));
  await expect(button(page, '토론 데모 시작')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await button(page, '토론 데모 시작').click();
  await button(page, '중지').click();
  await expect(button(page, '중지')).toBeHidden();
  await page.reload();
  await expect(button(page, '대화 설정')).toBeVisible();
  await expect(button(page, '중지')).toBeHidden();
  await button(page, '데모 초기화').click();
  await page.getByRole('alertdialog').getByRole('button', { name: '초기화' }).click();
  await expect(button(page, '지휘 데모 시작')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('unrelated'))).toBe('keep');
  await expect(page.locator('a[href^="#/rooms/"]')).toHaveCount(0);
});

test('a memory approval persists locally and changes the next schedule', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await button(page, '기억 데모 시작').click();
  await expect(page.getByText(/기획서 작성/).first()).toBeVisible();
  await page.goto('/#/memory');
  await button(page, '승인').first().click();
  await expect(page.getByText('메모리를 승인했어요.')).toBeVisible();
  await page.reload();
  await page.goto('/#/rooms');
  await button(page, '기억 데모 시작').click();
  await expect(page.getByText(/집중 시간 반영/).first()).toBeVisible();
});

test('denied work never produces a success report', async ({ page }) => {
  await button(page, '지휘 데모 시작').click();
  await page.getByRole('link', { name: '작업 열기' }).click();
  await button(page, '거부').click();
  await expect(button(page, '거부')).toBeHidden();
  await page.getByRole('link', { name: '대화로 돌아가기' }).click();
  await expect(page.getByText(/변경 사항을 적용하지 않고/).first()).toBeVisible();
  await page.reload();
  await expect(page.getByText(/변경 사항을 적용하지 않고/).first()).toBeVisible();
  await expect(page.getByText(/최종 보고 · 빠른 일정 등록/)).toHaveCount(0);
});

test('denied browser storage still allows a session and reset', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
    configurable: true, get() { throw new DOMException('Storage disabled', 'SecurityError'); },
  }));
  await page.reload();
  await expect(page.getByText(/브라우저 저장소를 사용할 수 없어/)).toBeVisible();
  await button(page, '기억 데모 시작').click();
  await expect(page.getByText(/기획서 작성/).first()).toBeVisible();
  await button(page, '데모 초기화').click();
  await page.getByRole('alertdialog').getByRole('button', { name: '초기화' }).click();
  await expect(button(page, '지휘 데모 시작')).toBeVisible();
});

test('broken saved entries and a malformed URL recover to a usable demo', async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('espera_demo_engine_v1', '{"threads":[null],"jobs":[{}]}');
    localStorage.setItem('espera_demo_support_v1', '{"projects":[null],"memories":[null]}');
    localStorage.setItem('espera_demo_new_room', 'null');
  });
  await page.goto('/#/rooms/%ZZ');
  await page.reload();
  await expect(button(page, '지휘 데모 시작')).toBeVisible();
  await page.goto('/#/new');
  await expect(page.getByText('새 대화', { exact: true }).first()).toBeVisible();
  await page.goto('/#/rooms');
  await button(page, '기억 데모 시작').click();
  await expect(page.getByText(/기획서 작성/).first()).toBeVisible();
});

test('missing screen chunk offers recovery without reloading in a loop', async ({ page }) => {
  await page.route('**/assets/WorkView-*.js', route => route.abort());
  await page.goto('/#/work');
  await expect(page.getByRole('alert').filter({ hasText: '화면을 불러오지 못했어요.' })).toBeVisible();
  await button(page, '홈으로').click();
  await expect(button(page, '토론 데모 시작')).toBeVisible();
});

test('the guide can launch a scenario and reach the memory inbox on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  const guide = button(page, '체험 가이드');
  await guide.click();
  const dialog = page.getByRole('dialog', { name: '체험 가이드' });
  await expect(dialog).toBeVisible();
  await button(page, '기억 체험하기').click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(/기획서 작성/).first()).toBeVisible();
  await guide.click();
  await dialog.getByRole('link', { name: '기억 열기' }).click();
  await expect(button(page, '승인').first()).toBeVisible();
  await expect(page).toHaveURL(/#\/memory$/);
});

test('the demo has no account to sign out of or delete', async ({ page }) => {
  await page.goto('/#/settings');
  await expect(page.getByText('체험 사용자')).toBeVisible();
  await expect(button(page, '로그아웃')).toHaveCount(0);
  await expect(button(page, '계정 삭제')).toHaveCount(0);
});
