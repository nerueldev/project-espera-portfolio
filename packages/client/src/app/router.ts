import { useCallback, useEffect, useState } from 'react';
import { AGENT_KEYS } from '@espera/shared';

/**
 * Hash routes (#/rooms/abc) so the PWA's back gesture, reloads and links from
 * messages (e.g. "#/work/<id>") all work without server-side routing.
 */
export type Route =
  | { name: 'rooms' }
  | { name: 'room'; id: string }
  | { name: 'new' }
  | { name: 'work'; id: string | null }
  | { name: 'memory' }
  | { name: 'settings'; section: string | null; item: string | null };

const settingsSections = new Set(['status', 'ai', 'principles', 'projects', 'chat', 'backup']);

export function parseRoute(hash: string): Route {
  let parts: string[];
  try {
    // Split first so encoded slashes stay inside the linked ID.
    parts = hash.replace(/^#?\/?/, '').replace(/\/$/, '').split('/').map(decodeURIComponent);
  } catch {
    return { name: 'rooms' };
  }
  const [name, id, item] = parts;
  const home = { name: 'rooms' } as const;
  if (parts.length > 3 || parts.includes('')) return home;
  switch (name) {
    case 'rooms': return id && !item ? { name: 'room', id } : home;
    case 'new': return id ? home : { name: 'new' };
    case 'work': return item ? home : { name: 'work', id: id ?? null };
    case 'memory': return id ? home : { name: 'memory' };
    case 'settings':
      if (id && !settingsSections.has(id)) return home;
      if (item && (id !== 'ai' || !AGENT_KEYS.some((key) => key === item))) return home;
      return { name: 'settings', section: id ?? null, item: item ?? null };
    default: return home;
  }
}

export function href(route: Route): string {
  switch (route.name) {
    case 'rooms': return '#/rooms';
    case 'room': return `#/rooms/${encodeURIComponent(route.id)}`;
    case 'new': return '#/new';
    case 'work': return route.id ? `#/work/${encodeURIComponent(route.id)}` : '#/work';
    case 'memory': return '#/memory';
    case 'settings': {
      const section = route.section ? `/${encodeURIComponent(route.section)}` : '';
      const item = route.item ? `/${encodeURIComponent(route.item)}` : '';
      return `#/settings${section}${item}`;
    }
  }
}

export function navigate(route: Route, replace = false): void {
  const target = href(route);
  if (replace) window.history.replaceState(null, '', target);
  else window.location.hash = target;
  if (replace) window.dispatchEvent(new HashChangeEvent('hashchange'));
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  const update = useCallback(() => setRoute(parseRoute(window.location.hash)), []);
  useEffect(() => {
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, [update]);
  return route;
}

/** The in-app back button: always to the parent screen (the swipe gesture uses browser history). */
export function goBack(parent: Route): void {
  navigate(parent);
}
