/**
 * Local OS notifications via the Web Notification API.
 * Gracefully degrades to a no-op outside secure contexts (e.g. LAN HTTP) or
 * when the user denies permission.
 */

/** @param {any} [win] */
export function notificationSupported(win = typeof window !== 'undefined' ? window : null) {
  return Boolean(win && win.isSecureContext && typeof win.Notification === 'function');
}

/** @param {any} [win] */
export async function requestNotificationPermission(win = typeof window !== 'undefined' ? window : null) {
  if (!notificationSupported(win)) return 'unsupported';
  const Ctor = win.Notification;
  if (Ctor.permission === 'granted' || Ctor.permission === 'denied') return Ctor.permission;
  if (typeof Ctor.requestPermission !== 'function') return Ctor.permission || 'default';
  try {
    return await Ctor.requestPermission();
  } catch {
    return Ctor.permission || 'denied';
  }
}

/**
 * Create a lightweight controller that tracks active Web Notifications by key
 * so resolved approvals/questions automatically dismiss stale OS alerts.
 *
 * @param {{ win?: any, onSelectSession?: ((sessionId: string) => void) | null }} [options]
 */
export function createAttentionNotifier({ win = typeof window !== 'undefined' ? window : null, onSelectSession = null } = {}) {
  /** @type {Map<string, any>} */
  const active = new Map();

  /** @param {{ key: string, sessionId?: string, title?: string, body?: string }} payload */
  function notify({ key, sessionId, title, body }) {
    if (!key || !notificationSupported(win)) return false;
    const Ctor = win.Notification;
    if (Ctor.permission !== 'granted') return false;
    try {
      const existing = active.get(key);
      if (existing) {
        try { existing.close?.(); } catch { /* ignore */ }
      }
      const note = new Ctor(title || 'Wisle 需要审批', {
        body: body || '',
        tag: `wisle-attention:${key}`,
        renotify: false,
      });
      active.set(key, note);
      note.onclick = () => {
        try { win.focus?.(); } catch { /* ignore */ }
        try { note.close?.(); } catch { /* ignore */ }
        active.delete(key);
        if (sessionId && typeof onSelectSession === 'function') {
          onSelectSession(sessionId);
        }
      };
      note.onclose = () => {
        if (active.get(key) === note) active.delete(key);
      };
      return true;
    } catch {
      return false;
    }
  }

  /** @param {string} key */
  function dismiss(key) {
    const note = active.get(key);
    if (!note) return;
    active.delete(key);
    try { note.close?.(); } catch { /* ignore */ }
  }

  function clear() {
    for (const note of active.values()) {
      try { note.close?.(); } catch { /* ignore */ }
    }
    active.clear();
  }

  return {
    supported: () => notificationSupported(win),
    requestPermission: () => requestNotificationPermission(win),
    notify,
    dismiss,
    clear,
  };
}
