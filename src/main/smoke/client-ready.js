'use strict';

/**
 * The boot document is never a substitute for the asynchronously created Harness view.
 * @template {{ isDestroyed: () => boolean }} T
 * @param {(owner: unknown) => T | null | undefined} getContents
 * @param {unknown} owner
 * @param {number} [timeoutMs]
 * @param {() => string | null | undefined} [getStartupFailure]
 * @returns {Promise<T>}
 */
async function waitForHarnessContents(getContents, owner, timeoutMs = 300_000, getStartupFailure = () => null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const failure = getStartupFailure();
    if (failure) throw new Error(`Desktop startup failed: ${failure}`);
    const contents = getContents(owner);
    if (contents && !contents.isDestroyed()) return contents;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('Harness WebContents was not created before the smoke deadline');
}

module.exports = { waitForHarnessContents };
