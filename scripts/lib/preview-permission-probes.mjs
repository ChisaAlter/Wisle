// Probe page builders and frame-probe collectors for verify-preview-permissions.mjs.
// Kept separate from the Electron entry so page assembly and per-frame result
// collection stay independently testable and below structure budgets.

/**
 * Source for `window.__runB2Probe`, installed in the top document and both iframes.
 *
 * It only defines the probe function; the runner invokes it per frame from the
 * main process after `loadURL` resolves. Self-starting inside an inline script
 * lets a frame issue `Notification.requestPermission()` while Chromium is still
 * committing that document in the browser process: the PermissionService pipe
 * can be bound to the outgoing document's context and torn down at commit,
 * dropping the Mojo response callback without ever consulting the Electron
 * permission handlers (the JS promise then never settles, even well past any
 * probe timeout).
 */
/**
 * @param {number} probeTimeoutMs
 * @param {boolean} hangNotifications
 */
function probeFunctionSource(probeTimeoutMs, hangNotifications) {
  return `
window.__runB2Probe = async function () {
  const results = {};
  function withTimeout(promise, ms) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; resolve('timeout'); } }, ms);
      Promise.resolve(promise).then(
        (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } },
        (error) => { if (!settled) { settled = true; clearTimeout(timer); resolve('rejected:' + ((error && error.name) || String(error))); } },
      );
    });
  }
  async function probe(name, run) {
    try {
      results[name] = await withTimeout(run(), ${probeTimeoutMs});
    } catch (error) {
      results[name] = 'threw:' + ((error && error.name) || String(error));
    }
  }
  await probe('notifications', async () => {
    if (typeof Notification === 'undefined') return 'unsupported';
    if (${hangNotifications ? 'true' : 'false'}) return new Promise(() => {});
    return await Notification.requestPermission();
  });
  await probe('geolocation', async () => {
    if (positiveControl) return 'skipped:positive-control';
    if (!navigator.geolocation) return 'unsupported';
    return await new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        () => resolve('granted'),
        (error) => resolve('denied:' + String(error.code)),
        { timeout: 1500 },
      );
    });
  });
  await probe('clipboardRead', async () => {
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') return 'unsupported';
    const text = await navigator.clipboard.readText();
    return 'granted:' + String(text).length;
  });
  for (const [name, permission] of [['geolocation', 'geolocation'], ['notifications', 'notifications'], ['clipboardRead', 'clipboard-read']]) {
    await probe('query_' + name, async () => {
      if (!navigator.permissions) return 'unsupported';
      const status = await navigator.permissions.query({ name: permission });
      return String(status.state);
    });
  }
  return { href: location.href, results };
};
`;
}

/**
 * @param {{ frameId: string, positiveControl: boolean, probeTimeoutMs: number, hangNotifications: boolean }} options
 */
export function previewFrameHtml({ frameId, positiveControl, probeTimeoutMs, hangNotifications }) {
  return `<!doctype html><meta charset="utf-8"><title>frame ${frameId}</title><script>
const positiveControl = ${positiveControl ? 'true' : 'false'};
${probeFunctionSource(probeTimeoutMs, hangNotifications)}
</script>`;
}

/**
 * @param {{ crossOriginPort: number, positiveControl: boolean, probeTimeoutMs: number, hangNotifications: boolean }} options
 */
export function previewMainHtml({ crossOriginPort, positiveControl, probeTimeoutMs, hangNotifications }) {
  return `<!doctype html><meta charset="utf-8"><title>B2 preview permission probe</title>
<script>
const positiveControl = ${positiveControl ? 'true' : 'false'};
${probeFunctionSource(probeTimeoutMs, hangNotifications)}
</script>
<iframe src="/frame.html?frameId=same"
        allow="geolocation; clipboard-read; notifications"
        width="300" height="200"></iframe>
<iframe src="http://127.0.0.1:${crossOriginPort}/frame.html?frameId=cross"
        allow="geolocation; clipboard-read; notifications"
        width="300" height="200"></iframe>`;
}

/**
 * Invoke `window.__runB2Probe` in each target frame and bound the wait. The
 * frames' documents are already committed in the browser process by the time
 * the main process's `loadURL` promise resolves, so their PermissionService
 * bindings are not racing navigation teardown.
 *
 * @param {any} webContents
 * @param {readonly string[]} expectedFrameIds
 * @param {number} resultTimeoutMs
 */
export async function collectPreviewFrameProbes(webContents, expectedFrameIds, resultTimeoutMs) {
  const mainFrame = webContents.mainFrame;
  /** @type {any[]} */
  const childFrames = mainFrame.frames;
  /** @param {string} frameId */
  const findChildFrame = (frameId) => childFrames.find((frame) => {
    try {
      return new URL(frame.url).searchParams.get('frameId') === frameId;
    } catch {
      return false;
    }
  });
  const targets = expectedFrameIds.map((frameId) => [
    frameId,
    frameId === 'main' ? mainFrame : findChildFrame(frameId),
  ]);
  const frames = await Promise.all(targets.map(async ([frameId, frame]) => {
    if (!frame || typeof frame.executeJavaScript !== 'function') {
      throw new Error(`probe results incomplete: missing frame ${String(frameId)}`);
    }
    let timer;
    try {
      return await Promise.race([
        frame.executeJavaScript('window.__runB2Probe()'),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(
              `probe results incomplete: ${String(frameId)} did not return within ${resultTimeoutMs}ms`,
            ));
          }, resultTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }));
  const last = Object.fromEntries(expectedFrameIds.map((frameId, index) => [frameId, frames[index]]));
  if (!expectedFrameIds.every((frameId) => last[frameId]?.results)) {
    throw new Error(`probe results incomplete: ${JSON.stringify(last)}`);
  }
  return last;
}

/**
 * @param {any[]} handlerDecisions
 * @param {string} frameId
 * @param {string | undefined} href
 */
function hasDeniedHandlerDecision(handlerDecisions, frameId, href) {
  const expectedMainFrame = frameId === 'main';
  return handlerDecisions.some((record) => (
    record.permission === 'notifications'
    && record.frameUrl === (href ?? null)
    && record.isMainFrame === expectedMainFrame
    && record.decision === false
    && record.callbackCount === 1
    && record.synchronous === true
    && record.threw === null
  ));
}

/**
 * Require each frame's `Notification.requestPermission()` outcome to be an
 * exact `'denied'` backed by a synchronous handler denial for that frame — a
 * dropped request or a `permissions.query` result alone can never stand in.
 *
 * @param {{ browserOutcomes: Record<string, any>, handlerDecisions: any[], frameIds: readonly string[] }} args
 */
export function collectNotificationRequestFailures({ browserOutcomes, handlerDecisions, frameIds }) {
  const failures = [];
  for (const frameId of frameIds) {
    const frame = browserOutcomes[frameId];
    const outcome = frame?.outcomes?.notifications;
    if (outcome !== 'denied') {
      failures.push({ frameId, expected: 'denied', actual: outcome ?? 'missing' });
    }
    if (!hasDeniedHandlerDecision(handlerDecisions, frameId, frame?.href)) {
      failures.push({
        frameId,
        expected: 'synchronous handler denial for this frame',
        actual: 'missing',
      });
    }
  }
  return failures;
}

/**
 * Electron flips `webContents.isDestroyed()` asynchronously after `destroy()`;
 * poll with a bounded deadline so a slow teardown fails explicitly.
 * @param {any} webContents
 * @param {number} timeoutMs
 */
export async function waitForWebContentsDestroyed(webContents, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (webContents.isDestroyed() !== true) {
    if (Date.now() >= deadline) {
      throw new Error(`guest webContents was not destroyed within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}
