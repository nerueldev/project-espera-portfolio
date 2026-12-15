import { expect, test, type Page } from '@playwright/test';

/**
 * Espera 2.0 browser checks against the real local `npm run dev` backend.
 * No agent server (AgentLink / AWS) is attached locally, so the app must report
 * itself as offline and still let the user manage projects and rooms.
 *
 * Only auth endpoints are faked, and only where a signed-in/required-auth
 * session is needed (OAuth handoff, logout).
 *
 * Not covered here because the 2.0 UI no longer exposes them:
 * - Account deletion (DELETE /api/auth/account) and the rejected-API-key (BYOK)
 *   error mapping: covered by server/client unit tests
 *   (packages/server auth/account tests, packages/client/src/tests/describe-error.test.ts).
 */

const unique = (prefix: string) => `${prefix} ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function prepare(page: Page) {
  await page.addInitScript(() => localStorage.setItem('espera_language', 'en'));
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  return pageErrors;
}

const SECRET_PATTERN = /bearer\s|token|secret|api[_-]?key|password|ghp_|gho_|sk-[a-z0-9]/i;

async function expectNoSecretsInWebStorage(page: Page) {
  const storage = await page.evaluate(() => ({
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
  }));
  for (const [key, value] of [...storage.local, ...storage.session]) {
    expect(`${key}=${value}`, `web storage entry ${key}`).not.toMatch(SECRET_PATTERN);
  }
  expect(storage.session).toEqual([]);
}

test('manages a project end to end from Settings and persists it in the backend', async ({ page }) => {
  const pageErrors = await prepare(page);
  const name = unique('E2E project');
  const renamed = `${name} renamed`;

  await page.goto('/#/settings');
  await expect(page.getByRole('heading', { name: '설정' })).toBeVisible();
  await page.getByRole('link', { name: '프로젝트', exact: true }).click();
  await expect(page).toHaveURL(/#\/settings\/projects$/);
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();

  // Create
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill(name);
  await page.getByLabel('What belongs in this project?').fill('Created by Playwright.');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();

  let listed = await (await page.request.get('/api/projects')).json();
  expect(JSON.stringify(listed)).toContain(name);

  // Update, then confirm it survives a reload (real persistence, not local state)
  await page.getByRole('button', { name: `Edit ${name}` }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Project name').fill(renamed);
  await dialog.getByLabel('What belongs in this project?').fill('Renamed by Playwright.');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { name: renamed })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: renamed })).toBeVisible();
  await expect(page.getByText('Renamed by Playwright.')).toBeVisible();

  // Delete
  await page.getByRole('button', { name: `Delete ${renamed}` }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('heading', { name: renamed })).toHaveCount(0);

  listed = await (await page.request.get('/api/projects')).json();
  expect(JSON.stringify(listed)).not.toContain(name);
  expect(pageErrors).toEqual([]);
});

test('creates an orchestrated room in a project and keeps its settings after reload', async ({ page }) => {
  const pageErrors = await prepare(page);
  const projectName = unique('E2E room project');
  const roomTitle = unique('E2E orchestrate room');

  const created = await page.request.post('/api/projects', { data: { name: projectName, description: 'Room scope' } });
  expect(created.ok()).toBe(true);
  const createdBody = await created.json();
  const project = createdBody.project ?? createdBody;
  expect(project.id).toBeTruthy();

  try {
    await page.goto('/#/new');
    await page.getByRole('button', { name: /^지휘/ }).click();
    await expect(page.getByRole('button', { name: /^지휘/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('지휘 설정')).toBeVisible();

    const conductor = page.getByLabel('지휘자');
    await expect(conductor.locator('option')).toHaveCount(3);
    await conductor.selectOption('gpt');
    const rounds = page.getByRole('group', { name: '위임 라운드' });
    const before = Number(await rounds.locator('span').innerText());
    await rounds.getByRole('button', { name: '줄이기' }).click();
    await expect(rounds.locator('span')).toHaveText(String(before - 1));
    const allowWork = page.getByRole('switch', { name: '실제 작업 위임' });
    if ((await allowWork.getAttribute('aria-checked')) === 'true') await allowWork.click();
    await expect(allowWork).toHaveAttribute('aria-checked', 'false');

    await page.getByLabel('제목').fill(roomTitle);
    await page.getByLabel('프로젝트').selectOption(project.id);
    await page.getByRole('button', { name: '대화 시작' }).click();

    await expect(page).toHaveURL(/#\/rooms\/[^/]+$/);
    const roomId = decodeURIComponent(new URL(page.url()).hash.split('/')[2]);
    await expect(page.getByText(roomTitle).first()).toBeVisible();

    // No agent server locally: the room tells the user why nobody can answer.
    await expect(page.getByText('에이전트 서버가 오프라인이라 AI가 답할 수 없습니다.')).toBeVisible();

    // Persistence in the backend
    const room = (await (await page.request.get(`/api/rooms/${encodeURIComponent(roomId)}`)).json()).room;
    expect(room.mode).toBe('orchestrate');
    expect(room.title).toBe(roomTitle);
    expect(room.projectId).toBe(project.id);
    expect(room.participants.length).toBeGreaterThanOrEqual(2);
    expect(room.participants).toContain('gpt');
    expect(room.settings.conductor).toBe('gpt');
    expect(room.settings.maxRounds).toBe(before - 1);
    expect(room.settings.allowWork).toBe(false);

    // ...and after a full reload the room is still listed and openable.
    await page.reload();
    await expect(page.getByText(roomTitle).first()).toBeVisible();
    const rooms = (await (await page.request.get('/api/rooms')).json()).rooms as Array<{ id: string }>;
    expect(rooms.map((r) => r.id)).toContain(roomId);

    // A turn cannot run without the agent server; the backend must not keep an unanswered message.
    const turn = await page.request.post(`/api/rooms/${encodeURIComponent(roomId)}/turns`, { data: { content: 'hello' } });
    expect(turn.status()).toBe(503);
    const after = (await (await page.request.get(`/api/rooms/${encodeURIComponent(roomId)}`)).json()).messages;
    expect(after).toEqual([]);

    await expectNoSecretsInWebStorage(page);
  } finally {
    await page.request.delete(`/api/projects/${encodeURIComponent(project.id)}`);
  }
  expect(pageErrors).toEqual([]);
});

test('reports the agent server as offline in status and on the rooms home', async ({ page }) => {
  const pageErrors = await prepare(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const agents = await (await page.request.get('/api/agents')).json();
  expect(agents.server.connected).toBe(false);
  expect(agents.agents.map((a: { agentKey: string }) => a.agentKey).sort()).toEqual(['gemini', 'claude', 'gpt'].sort());

  await page.goto('/#/rooms');
  await expect(page.getByRole('heading', { name: '대화' })).toBeVisible();
  const pill = page.getByRole('button', { name: /확인 필요|참고/ });
  await expect(pill).toBeVisible();
  await pill.click();
  await expect(page).toHaveURL(/#\/settings\/status$/);
  await expect(page.getByText('에이전트 서버', { exact: true })).toBeVisible();
  await expect(page.getByText('오프라인', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'CLI 다시 확인' })).toBeDisabled();
  await expectNoSecretsInWebStorage(page);
  expect(pageErrors).toEqual([]);
});

test('keeps the 2.0 workspace usable on a phone', async ({ page }) => {
  const pageErrors = await prepare(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');

  const tabs = page.getByRole('navigation', { name: '메뉴' });
  await expect(tabs).toBeVisible();
  for (const label of ['대화', '작업', '기억', '설정']) await expect(tabs.getByRole('link', { name: label })).toBeVisible();
  await expect(page.getByRole('searchbox').or(page.getByRole('textbox', { name: '대화 검색' }))).toBeVisible();

  // Floating "new room" button opens the full-height new-room screen without the tab bar.
  await page.getByRole('link', { name: '새 대화' }).click();
  await expect(page).toHaveURL(/#\/new$/);
  await expect(page.getByRole('button', { name: '대화 시작' })).toBeVisible();
  await expect(tabs).toBeHidden();
  await page.getByRole('button', { name: '뒤로' }).click();
  await expect(tabs).toBeVisible();

  // Drill into Settings → status and back with the in-app back button.
  await tabs.getByRole('link', { name: '설정' }).click();
  await expect(page.getByRole('heading', { name: '설정' })).toBeVisible();
  await page.getByRole('link', { name: /상태와 로그인/ }).click();
  await expect(page.getByText('오프라인', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '뒤로' }).click();
  await expect(page.getByRole('heading', { name: '설정' })).toBeVisible();

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  expect(pageErrors).toEqual([]);
});

test('completes a GitHub handoff before auth checks on mobile', async ({ page }) => {
  const pageErrors = await prepare(page);
  await page.setViewportSize({ width: 390, height: 844 });
  let exchanged = false;

  await page.route('**/api/auth/exchange', async (route) => {
    const body = route.request().postDataJSON() as { ticket?: string };
    expect(body.ticket).toBe('single-use-test-handoff');
    exchanged = true;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.route('**/api/auth/me', async (route) => {
    expect(exchanged).toBe(true);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        authenticated: true,
        required: true,
        configured: true,
        user: { id: 'user_github_1', name: 'Beta User', email: 'beta@example.com' },
      }),
    });
  });

  await page.goto('/#espera_handoff=single-use-test-handoff');
  await expect(page.getByRole('navigation', { name: '메뉴' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '대화' })).toBeVisible();
  expect(await page.evaluate(() => window.location.hash)).not.toContain('espera_handoff');
  expect(exchanged).toBe(true);
  expect(pageErrors).toEqual([]);
  await expectNoSecretsInWebStorage(page);
});

test('logs out from Settings and returns to the sign-in screen', async ({ page }) => {
  const pageErrors = await prepare(page);
  let signedIn = true;
  let logoutRequests = 0;

  await page.route('**/api/auth/me', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      authenticated: signedIn,
      required: true,
      configured: true,
      user: signedIn ? { id: 'user_logout_test', name: 'Logout Test', email: 'logout@example.com' } : null,
    }),
  }));
  await page.route('**/api/auth/logout', async (route) => {
    signedIn = false;
    logoutRequests += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  await page.goto('/#/settings');
  await expect(page.getByText('Logout Test')).toBeVisible();
  await page.getByRole('button', { name: '로그아웃' }).click();
  await expect(page.getByText('Welcome to Espera')).toBeVisible();
  expect(logoutRequests).toBe(1);
  await expect(page.getByRole('navigation', { name: '메뉴' })).toHaveCount(0);

  await page.reload();
  await expect(page.getByText('Welcome to Espera')).toBeVisible();
  await expectNoSecretsInWebStorage(page);
  expect(pageErrors).toEqual([]);
});
