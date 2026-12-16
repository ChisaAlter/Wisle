import { connectNotificationWorker } from './notification-worker.js';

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
  const container = win?.navigator?.serviceWorker;
  /** @type {ReturnType<typeof connectNotificationWorker> | null} */
  let connection = null;
  container?.addEventListener('message', (/** @type {any} */ event) => {
    if (event.data?.type !== 'wisle-notification') return;
    for (const note of active.values()) {
      if (note.tag === event.data.key && note.worker === event.source) note.onclick();
    }
  });

  /** @param {{ key: string, sessionId?: string, title?: string, body?: string }} payload */
  function notify({ key, sessionId, title, body }) {
    if (!key || !notificationSupported(win)) return false;
    const Ctor = win.Notification;
    if (Ctor.permission !== 'granted') return false;
    dismiss(key);
    const label = title || 'Wisle 需要审批';
    const options = { body: body || '', tag: `wisle-attention:${key}`, renotify: false };
    let note;
    try {
      note = new Ctor(label, options);
    } catch {
      // Mobile browsers that disallow new Notification require showNotification.
      if (!container) return false;
      const pending = { tag: '', worker: null, close() {} };
      note = pending;
      connection ??= connectNotificationWorker(container);
      void connection.then(async ({ registration, clientId }) => {
        if (active.get(key) !== pending) return;
        const tag = `wisle:${clientId}:${win.crypto.randomUUID()}`;
        pending.tag = tag;
        pending.worker = /** @type {any} */ (registration.active);
        pending.close = () => {
          void registration.getNotifications({ tag }).then((items) => {
            for (const item of items) item.close();
          }).catch(() => { /* The browser may already have retired the notification registration. */ });
        };
        await registration.showNotification(label, { ...options, tag, data: { clientId } });
        if (active.get(key) !== pending) pending.close();
      }).catch(() => {
        connection = null;
        if (active.get(key) === pending) active.delete(key);
      });
    }
    active.set(key, note);
    note.onclick = () => {
      if (active.get(key) !== note) return;
      try { win.focus?.(); } catch { /* ignore */ }
      dismiss(key);
      if (sessionId) onSelectSession?.(sessionId);
    };
    note.onclose = () => {
      if (active.get(key) === note) active.delete(key);
    };
    return true;
  }

  /** @param {string} key */
  function dismiss(key) {
    const note = active.get(key);
    if (!note) return;
    active.delete(key);
    try { note.close?.(); } catch { /* ignore */ }
  }

  function clear({ keepResults = false } = {}) {
    for (const key of active.keys()) {
      if (!keepResults || !key.startsWith('result:')) dismiss(key);
    }
  }

  return {
    supported: () => notificationSupported(win),
    requestPermission: () => requestNotificationPermission(win),
    notify,
    dismiss,
    clear,
  };
}
