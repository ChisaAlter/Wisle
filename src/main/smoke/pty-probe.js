'use strict';

/**
 * Real PTY probe for launch smoke: proves node-pty can spawn a shell inside
 * Electron and echo a unique marker, or reports the exact failure reason.
 * @param {any} desktopResources
 * @param {string | undefined} cwd
 * @returns {Promise<string>}
 */
async function probePtyEcho(desktopResources, cwd) {
  /** @type {string} */
  let ptyStatus;
  /** @type {any} */
  let created = null;
  let unsubscribePty = () => {};
  let cancelPtyMarker = () => {};
  try {
    created = await Promise.race([
      desktopResources.pty.create({ cwd, cols: 80, rows: 24 }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('pty-create timed out')), 15_000)),
    ]);
    ptyStatus = `created:${created.id}`;
    const marker = `dshd-smoke-ok-${process.pid}-${Date.now()}`;
    let output = '';
    /** @type {() => void} */
    let markerSeen = () => {};
    const markerOutput = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        reject(new Error('pty marker timed out'));
      }, 10_000);
      cancelPtyMarker = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
        }
      };
      markerSeen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(undefined);
      };
    });
    unsubscribePty = desktopResources.pty.onEvent((/** @type {string} */ channel, /** @type {any} */ payload) => {
      if (channel !== 'shell:pty-data' || payload.id !== created.id) {
        return;
      }
      output = `${output}${String(payload.data || '')}`.slice(-8_192);
      if (output.includes(marker)) {
        markerSeen();
      }
    });
    await desktopResources.pty.write(created.id, `echo ${marker}\r`);
    await markerOutput;
    ptyStatus = 'echoed:ok';
  } catch (error) {
    ptyStatus = `unavailable:${error instanceof Error ? error.message : String(error)}`;
  } finally {
    cancelPtyMarker();
    unsubscribePty();
    if (created) {
      await desktopResources.pty.kill(created.id).catch(() => { /* The test outcome is already recorded; its PTY may already have exited. */ });
    }
  }
  return ptyStatus;
}

module.exports = { probePtyEcho };
