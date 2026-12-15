import { describe, expect, it } from 'vitest';
import { href, parseRoute, type Route } from '../app/router.js';

describe('parseRoute', () => {
  it.each(['#/%', '#/rooms/%2', '#/work/%GG', '#/settings/ai/%E0%A4%A', '#/work/%FF'])(
    'falls back to rooms for malformed escapes or invalid UTF-8 in %s', (hash) => {
      expect(parseRoute(hash)).toEqual({ name: 'rooms' });
    },
  );

  it.each([
    '', '#/', '#/unknown', '#/new/extra', '#/memory/extra', '#/rooms/a/b', '#/work/a/b',
    '#/settings/unknown', '#/settings//ai', '#/settings/status/extra', '#/settings/ai/unknown',
    '#/settings/ai/gpt/extra',
  ])('uses rooms for an empty or unknown path: %s', (hash) => {
    expect(parseRoute(hash)).toEqual({ name: 'rooms' });
  });

  it('decodes each segment once and accepts a trailing slash', () => {
    expect(parseRoute('#/work/a%2Fb%252Fc/')).toEqual({ name: 'work', id: 'a/b%2Fc' });
    expect(parseRoute('#settings/ai/gpt')).toEqual({ name: 'settings', section: 'ai', item: 'gpt' });
  });
});

describe('hash deep links', () => {
  const routes: Route[] = [
    { name: 'rooms' }, { name: 'new' }, { name: 'memory' },
    { name: 'room', id: '대화 / 100%#1' },
    { name: 'work', id: null }, { name: 'work', id: 'job/1?x=2' },
    { name: 'settings', section: null, item: null },
    { name: 'settings', section: 'projects', item: null },
    { name: 'settings', section: 'principles', item: null },
    { name: 'settings', section: 'ai', item: 'gpt' },
  ];

  it.each(routes)('round-trips %j', (route) => {
    expect(parseRoute(href(route))).toEqual(route);
  });
});
