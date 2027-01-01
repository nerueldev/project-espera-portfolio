// Saving a convenience preference must never block sending a message or creating work.
export function readPreference(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function writePreference(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Continue with the current React state. */ }
}

const DISPLAY_KEYS = ['espera_theme', 'espera_language'];

/** Forgets what this browser remembered for an account. Theme and language belong to the device and stay. */
export function clearAccountPreferences() {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('espera_') && !DISPLAY_KEYS.includes(key)) localStorage.removeItem(key);
    }
  } catch { /* Storage is unavailable, so nothing was saved. */ }
}
