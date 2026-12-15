// Saving a convenience preference must never block sending a message or creating work.
export function readPreference(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function writePreference(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Continue with the current React state. */ }
}
