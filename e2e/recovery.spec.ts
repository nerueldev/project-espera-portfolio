import { expect, test } from '@playwright/test';

test('reopens a closed room stream and resynchronizes the report after an outage', async ({ page }) => {
  const created = await page.request.post('/api/rooms', { data: {
    mode: 'orchestrate', participants: ['gpt', 'claude'], title: 'Reconnect',
  } });
  const { room } = await created.json();
  let available = false;
  let reconnected = false;
  await page.route('**/api/rooms/' + room.id, route => route.fulfill({ json: {
    room, messages: reconnected ? [{
      id: 'msg-final', role: 'assistant', agentKey: 'gpt', runStatus: 'ok',
      content: '복구된 최종 보고', createdAt: new Date().toISOString(),
    }] : [],
    state: { status: reconnected ? 'idle' : 'running', turnsDone: 1, maxTurns: 1, pending: [] },
  } }));
  await page.route('**/api/rooms/' + room.id + '/stream', route => {
    if (!available) return route.fulfill({ status: 503, body: 'offline' });
    reconnected = true;
    return route.fulfill({ contentType: 'text/event-stream', body: 'event: room.state\ndata: {"status":"idle","pending":[]}\n\n' });
  });
  await page.goto('/#/rooms/' + room.id);
  const stop = page.getByRole('button', { name: '중지', exact: true });
  await expect(stop).toBeVisible();
  await expect(page.getByText(/재연결 중/)).toBeVisible();
  available = true;
  await expect(page.getByText('복구된 최종 보고')).toBeVisible({ timeout: 10000 });
  await expect(stop).toBeHidden();
});

test('a failed room stop can be retried and only a refreshed idle state clears the controls', async ({ page }) => {
  const created = await page.request.post('/api/rooms', { data: {
    mode: 'orchestrate', participants: ['gpt', 'claude'], title: 'Stop retry',
  } });
  const { room } = await created.json();
  let attempts = 0;
  await page.route('**/api/rooms/' + room.id, route => route.fulfill({ json: {
    room, messages: [], state: { status: attempts < 2 ? 'running' : 'idle', turnsDone: 1, maxTurns: 2, pending: [] },
  } }));
  await page.route('**/api/rooms/' + room.id + '/stop', route => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 502, json: { message: '중지 확인 실패' } })
      : route.fulfill({ json: { ok: true, canceled: 0 } });
  });
  await page.goto('/#/rooms/' + room.id);
  const stop = page.getByRole('button', { name: '중지', exact: true });
  await stop.click();
  const retry = page.getByRole('button', { name: '다시 시도', exact: true });
  await expect(retry).toBeVisible();
  await expect(stop).toBeEnabled();
  await retry.click();
  await expect(stop).toBeHidden();
  await expect(retry).toBeHidden();
  expect(attempts).toBe(2);
});

test('work detail keeps stop errors across refreshes and handles a missing remote job', async ({ page }) => {
  let attempts = 0;
  let refreshes = 0;
  await page.route('**/api/work/job', route => {
    if (attempts === 1) refreshes++;
    return route.fulfill({ json: attempts === 2 ? { agent: null } : {
      agent: { id: 'job', title: 'Review', status: 'running', pendingPermissions: [] }, timeline: [],
    } });
  });
  await page.route('**/api/work/job/stop', route => {
    attempts++;
    return route.fulfill({ json: { ok: attempts > 1 } });
  });
  await page.goto('/#/work/job');
  const stop = page.getByRole('button', { name: '중지', exact: true });
  await stop.click();
  await expect.poll(() => refreshes).toBeGreaterThan(0);
  await expect(page.getByRole('alert').filter({ hasText: '서버가 중지를 확인하지 않았습니다' })).toBeVisible();
  await stop.click();
  await expect(page.getByText('작업을 찾을 수 없습니다.')).toBeVisible();
  await expect(stop).toBeDisabled();
  expect(attempts).toBe(2);
});

test('a first message that could not be sent is still in the composer of the new room', async ({ page }) => {
  let attempts = 0;
  await page.route('**/api/rooms/*/turns', route => {
    attempts++;
    return route.fulfill({ status: 503, json: { error: 'agent_server_offline' } });
  });
  await page.goto('/#/new');
  await page.getByLabel('첫 메시지', { exact: true }).fill('잃어버리면 안 되는 긴 첫 메시지');
  await page.getByRole('button', { name: '시작하고 보내기' }).click();
  const composer = page.getByRole('textbox', { name: '메시지', exact: true });
  await expect(composer).toHaveValue('잃어버리면 안 되는 긴 첫 메시지');
  // It survives leaving the room, and a sent or cleared draft does not come back.
  const room = page.url();
  await page.goto('/#/rooms');
  await expect(composer).toBeHidden();
  await page.goto(room);
  await expect(composer).toHaveValue('잃어버리면 안 되는 긴 첫 메시지');
  await composer.fill('');
  await page.goto('/#/rooms');
  await expect(composer).toBeHidden();
  await page.goto(room);
  await expect(composer).toHaveValue('');
  expect(attempts).toBe(1);
});
