// Loaded both by the app and as a module worker scoped to ui/. No fetch interception.
// The worker only needs a tab identity. The originating tab owns the session mapping.
const worker = /** @type {any} */ (globalThis);
if (typeof window === 'undefined' && worker.clients && worker.registration) {
  worker.addEventListener('message', (/** @type {any} */ event) => {
    if (event.data === 'wisle-client') event.ports[0]?.postMessage(event.source.id);
  });
  worker.addEventListener('notificationclick', (/** @type {any} */ event) => {
    const note = event.notification;
    note.close();
    event.waitUntil((async () => {
      const client = await worker.clients.get(note.data?.clientId);
      if (client) {
        await client.focus();
        client.postMessage({ type: 'wisle-notification', key: note.tag });
      }
    })());
  });
}

/** @param {ServiceWorkerContainer} container */
export async function connectNotificationWorker(container) {
  const registration = await container.register(import.meta.url, { type: 'module' });
  const active = registration.active || registration.installing || registration.waiting;
  if (!active) throw new Error('通知服务尚未就绪，请稍后重试。');
  if (active.state !== 'activated') {
    await new Promise((resolve, reject) => {
      function changed() {
        if (active?.state === 'activated') resolve(undefined);
        else if (active?.state === 'redundant') reject(new Error('通知服务不可用，请刷新页面后重试。'));
        else return;
        active.removeEventListener('statechange', changed);
      }
      active.addEventListener('statechange', changed);
      changed();
    });
  }
  const channel = new MessageChannel();
  const clientId = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      channel.port1.close();
      reject(new Error('通知服务超时，请重试。'));
    }, 5000);
    channel.port1.onmessage = (event) => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(event.data);
    };
    active.postMessage('wisle-client', [channel.port2]);
  });
  return { registration, clientId };
}
