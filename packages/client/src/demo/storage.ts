const volatile = new Set<string>();
const listeners = new Set<() => void>();
const clearCaches = new Set<() => void>();

export const isDemoStorageVolatile = () => volatile.size > 0;

export function subscribeDemoStorage(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function setVolatile(key: string, value: boolean) {
  const before = isDemoStorageVolatile();
  if (value) volatile.add(key);
  else volatile.delete(key);
  if (before !== isDemoStorageVolatile()) for (const listener of listeners) listener();
}

export function demoStore<T>(key: string, initial: () => T, restore: (data: T) => T | undefined, persistSeed = false) {
  // Compare the serialized value so other tabs remain visible without parsing
  // and checking the entire history on every 70 ms stream tick.
  let cache: { raw: string | null; state: T } | undefined;
  let unreadable = false;
  clearCaches.add(() => {
    cache = undefined;
    unreadable = false;
    setVolatile(key, false);
  });

  function save(state: T) {
    // Never overwrite a persisted session we couldn't read.
    if (unreadable) return;
    try {
      const raw = JSON.stringify(state);
      localStorage.setItem(key, raw);
      cache = { raw, state };
    } catch {
      cache = { raw: null, state };
      setVolatile(key, true);
      return;
    }
    setVolatile(key, false);
  }

  function load(): T {
    if (cache && volatile.has(key)) return cache.state;
    let raw: string | null;
    try { raw = localStorage.getItem(key); }
    catch {
      unreadable = true;
      cache ??= { raw: null, state: initial() };
      setVolatile(key, true);
      return cache.state;
    }
    if (cache && cache.raw === raw) return cache.state;
    let restored: T | undefined;
    if (raw !== null) {
      try { restored = restore(JSON.parse(raw)); }
      catch { /* Corrupt JSON is recoverable, not a storage access failure. */ }
    }
    const state = restored ?? initial();
    cache = { raw, state };
    if (restored === undefined && persistSeed) save(state);
    return state;
  }

  return { load, save };
}

export function clearDemoCaches() {
  for (const clear of clearCaches) clear();
}
