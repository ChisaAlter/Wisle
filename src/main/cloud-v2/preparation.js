'use strict';

const { createCloudError, errorCodeOf } = require('../crypto-envelope');

/**
 * Cancel preparation even if a provider ignores AbortSignal. Do not race
 * transfers of ownership, credit holds, commits or their cleanup against an
 * abort. Those operations must reconcile their receipts in the journal.
 *
 * @template T
 * @param {AbortSignal | undefined} signal
 * @param {() => Promise<T>} start
 * @returns {Promise<T>}
 */
async function awaitPreparation(signal, start) {
  if (!signal) return start();
  const reason = () => errorCodeOf(signal.reason)
    ? signal.reason
    : createCloudError('CONNECTION_CHANGED', 'The account or space changed during preparation');
  if (signal.aborted) throw reason();
  let stop = () => {};
  try {
    const result = await /** @type {Promise<T>} */ (new Promise((resolve, reject) => {
      stop = () => reject(reason());
      signal.addEventListener('abort', stop, { once: true });
      Promise.resolve(start()).then(resolve, reject);
    }));
    if (signal.aborted) throw reason();
    return result;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

module.exports = { awaitPreparation };
