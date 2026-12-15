import { clearDemoCaches } from './storage.js';

export function resetDemo() {
  if (import.meta.env.MODE !== 'demo') return;
  clearDemoCaches();
  try {
    const storage = localStorage;
    for (let i = storage.length - 1; i >= 0; i--) {
      try {
        const key = storage.key(i);
        if (key?.startsWith('espera_demo_')) storage.removeItem(key);
      } catch { /* Continue with the other demo keys. */ }
    }
  } catch { /* Even accessing localStorage can throw SecurityError. */ }
  location.replace('#/rooms');
  location.reload();
}
