'use strict';

// Shared live-region announcer for every shell surface: file:// pages load it
// as ../shared/live-announcer.js and Node tests require it. The mobile SPA
// cannot reach this file — the public deploy only uploads mobile/web/ — so it
// keeps an in-place ESM copy at mobile/web/ui/live-announcer.js,
// contract-tested by src/shared/live-announcer.test.js.
//
// Persistent visually hidden role="status" (polite) and role="alert"
// (assertive) nodes are mounted in the DOM ahead of text updates so assistive
// technologies reliably detect changes (WCAG F103 / ARIA22 / ARIA19).
//
//   createLiveAnnouncer(options?) — create an isolated announcer instance.
//   announce(message, options?)   — announce through the document's default
//                                   announcer instance.

/**
 * @typedef {'polite' | 'assertive'} LivePoliteness
 */

/**
 * @typedef {Object} AnnounceOptions
 * @property {LivePoliteness} [politeness]
 * @property {string} [dedupeKey]
 * @property {boolean} [force]
 * @property {number} [throttleMs]
 */

/**
 * @typedef {Object} LiveAnnouncerOptions
 * @property {Document} [doc]
 * @property {() => number} [now]
 * @property {typeof setTimeout} [setTimeout]
 * @property {typeof clearTimeout} [clearTimeout]
 * @property {number} [dedupeMs]
 * @property {number} [throttleMs]
 */

/**
 * @typedef {Object} LiveAnnouncer
 * @property {(message: string, options?: AnnounceOptions) => boolean} announce
 * @property {() => void} clear
 * @property {() => void} dispose
 * @property {() => { polite: Element | null, assertive: Element | null }} getNodes
 */

/**
 * @typedef {Object} WhaleLiveAnnouncer
 * @property {(options?: LiveAnnouncerOptions) => LiveAnnouncer} createLiveAnnouncer
 * @property {(message: string, options?: AnnounceOptions) => boolean} announce
 */

const whaleLiveAnnouncer = (() => {
  const DEFAULT_DEDUPE_MS = 1500;
  const DEFAULT_POLITE_THROTTLE_MS = 250;

  /** @type {Record<string, string>} */
  const VISUALLY_HIDDEN_STYLES = {
    position: 'fixed',
    width: '1px',
    height: '1px',
    padding: '0',
    margin: '-1px',
    overflow: 'hidden',
    clip: 'rect(0, 0, 0, 0)',
    'clip-path': 'inset(50%)',
    'white-space': 'nowrap',
    border: '0',
    'pointer-events': 'none',
  };

  /**
   * @param {string} name
   * @returns {string}
   */
  function camel(name) {
    return String(name).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
  }

  /**
   * @param {Element} el
   */
  function applyVisuallyHidden(el) {
    const css = /** @type {*} */ (el).style;
    if (!css) return;
    for (const [prop, value] of Object.entries(VISUALLY_HIDDEN_STYLES)) {
      if (typeof css.setProperty === 'function') {
        css.setProperty(prop, value);
      } else {
        css[camel(prop)] = value;
      }
    }
  }

  /**
   * @param {*} message
   * @returns {string}
   */
  function normalizeMessage(message) {
    return String(message ?? '').replace(/\s+/g, ' ').trim();
  }

  /**
   * @param {Document | null | undefined} doc
   * @returns {Element | null}
   */
  function resolveHost(doc) {
    if (!doc) return null;
    return doc.body || doc.documentElement || null;
  }

  /**
   * @param {Document} doc
   * @param {LivePoliteness} politeness
   * @returns {Element}
   */
  function createRegionNode(doc, politeness) {
    const node = doc.createElement('div');
    node.setAttribute('class', 'whale-live-region sr-only');
    node.setAttribute('data-whale-live-region', politeness);
    node.setAttribute('role', politeness === 'assertive' ? 'alert' : 'status');
    node.setAttribute('aria-live', politeness);
    node.setAttribute('aria-atomic', 'true');
    applyVisuallyHidden(node);
    return node;
  }

  /**
   * @param {LiveAnnouncerOptions} [options]
   * @returns {LiveAnnouncer}
   */
  function createLiveAnnouncer(options = {}) {
    const doc = options.doc ?? (typeof document !== 'undefined' ? document : null);
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const schedule = typeof options.setTimeout === 'function'
      ? options.setTimeout
      : (/** @type {() => void} */ fn, /** @type {number} */ ms) => globalThis.setTimeout(fn, ms);
    const cancel = typeof options.clearTimeout === 'function'
      ? options.clearTimeout
      : (/** @type {ReturnType<typeof setTimeout>} */ id) => globalThis.clearTimeout(id);
    const dedupeMs = typeof options.dedupeMs === 'number' && Number.isFinite(options.dedupeMs) && options.dedupeMs >= 0
      ? options.dedupeMs
      : DEFAULT_DEDUPE_MS;
    const defaultPoliteThrottleMs = typeof options.throttleMs === 'number' && Number.isFinite(options.throttleMs) && options.throttleMs >= 0
      ? options.throttleMs
      : DEFAULT_POLITE_THROTTLE_MS;

    /** @type {{ polite: Element | null, assertive: Element | null }} */
    const nodes = { polite: null, assertive: null };
    /**
     * @typedef {{
     *   lastKey: string,
     *   lastText: string,
     *   lastAt: number,
     *   lastFlushedAt: number,
     *   pending: { key: string, text: string } | null,
     *   timer: ReturnType<typeof setTimeout> | null,
     * }} ChannelState
     */
    /** @type {{ polite: ChannelState, assertive: ChannelState }} */
    const channels = {
      polite: { lastKey: '', lastText: '', lastAt: -Infinity, lastFlushedAt: -Infinity, pending: null, timer: null },
      assertive: { lastKey: '', lastText: '', lastAt: -Infinity, lastFlushedAt: -Infinity, pending: null, timer: null },
    };
    let disposed = false;

    /**
     * @param {Element} host
     * @param {Element} node
     */
    function attachNode(host, node) {
      if (typeof host.appendChild === 'function') {
        host.appendChild(node);
      } else if (typeof (/** @type {*} */ (host)).append === 'function') {
        (/** @type {*} */ (host)).append(node);
      }
    }

    function ensureNodes() {
      if (disposed || !doc) return false;
      const host = resolveHost(doc);
      if (!host) return false;
      for (const politeness of /** @type {LivePoliteness[]} */ (['polite', 'assertive'])) {
        const existing = nodes[politeness];
        if (!existing) {
          const created = createRegionNode(doc, politeness);
          attachNode(host, created);
          nodes[politeness] = created;
        } else if ((/** @type {*} */ (existing)).isConnected === false) {
          attachNode(host, existing);
        }
      }
      return true;
    }

    // Mount persistent live regions up front when a host is already available (F103).
    ensureNodes();

    /**
     * @param {LivePoliteness} politeness
     * @param {string} key
     * @param {string} text
     */
    function write(politeness, key, text) {
      if (disposed || !ensureNodes()) return;
      const node = nodes[politeness];
      if (!node) return;
      const channel = channels[politeness];
      const ts = now();
      if (node.textContent === text) {
        node.textContent = '';
      }
      node.textContent = text;
      channel.lastKey = key;
      channel.lastText = text;
      channel.lastAt = ts;
      channel.lastFlushedAt = ts;
    }

    /**
     * @param {ChannelState} channel
     * @param {string} key
     * @param {string} text
     * @param {number} ts
     * @returns {boolean}
     */
    function isDuplicate(channel, key, text, ts) {
      const sameAsPending = Boolean(channel.pending && channel.pending.key === key && channel.pending.text === text);
      const sameAsLast = channel.lastKey === key && channel.lastText === text && (ts - channel.lastAt) < dedupeMs;
      return sameAsPending || sameAsLast;
    }

    /**
     * @param {LivePoliteness} politeness
     * @param {number | undefined} requested
     * @returns {number}
     */
    function resolveThrottle(politeness, requested) {
      if (typeof requested === 'number' && Number.isFinite(requested) && requested >= 0) {
        return requested;
      }
      return politeness === 'assertive' ? 0 : defaultPoliteThrottleMs;
    }

    /**
     * @param {LivePoliteness} politeness
     * @param {ChannelState} channel
     * @param {string} key
     * @param {string} text
     * @param {number} delay
     */
    function scheduleWrite(politeness, channel, key, text, delay) {
      channel.pending = { key, text };
      if (channel.timer !== null) return;
      channel.timer = schedule(() => {
        channel.timer = null;
        const next = channel.pending;
        channel.pending = null;
        if (next) write(politeness, next.key, next.text);
      }, Math.max(0, delay));
    }

    /**
     * @param {string} message
     * @param {AnnounceOptions} [announceOptions]
     * @returns {boolean}
     */
    function announce(message, announceOptions = {}) {
      if (disposed) return false;
      const text = normalizeMessage(message);
      if (!text || !ensureNodes()) return false;

      const politeness = announceOptions.politeness === 'assertive' ? 'assertive' : 'polite';
      const channel = channels[politeness];
      const key = typeof announceOptions.dedupeKey === 'string' && announceOptions.dedupeKey
        ? announceOptions.dedupeKey
        : text;
      const ts = now();

      if (announceOptions.force !== true && isDuplicate(channel, key, text, ts)) {
        return false;
      }

      const throttleMs = resolveThrottle(politeness, announceOptions.throttleMs);
      const elapsed = ts - channel.lastFlushedAt;
      if (throttleMs > 0 && elapsed < throttleMs) {
        scheduleWrite(politeness, channel, key, text, throttleMs - elapsed);
        return true;
      }

      if (channel.timer !== null) {
        cancel(channel.timer);
        channel.timer = null;
      }
      channel.pending = null;
      write(politeness, key, text);
      return true;
    }

    function clear() {
      for (const politeness of /** @type {LivePoliteness[]} */ (['polite', 'assertive'])) {
        const channel = channels[politeness];
        if (channel.timer !== null) {
          cancel(channel.timer);
          channel.timer = null;
        }
        channel.pending = null;
        channel.lastKey = '';
        channel.lastText = '';
        channel.lastAt = -Infinity;
        if (nodes[politeness]) {
          nodes[politeness].textContent = '';
        }
      }
    }

    function dispose() {
      clear();
      disposed = true;
      for (const politeness of /** @type {LivePoliteness[]} */ (['polite', 'assertive'])) {
        const node = nodes[politeness];
        if (node && typeof (/** @type {*} */ (node)).remove === 'function') {
          (/** @type {*} */ (node)).remove();
        }
        nodes[politeness] = null;
      }
    }

    function getNodes() {
      return { polite: nodes.polite, assertive: nodes.assertive };
    }

    return { announce, clear, dispose, getNodes };
  }

  /** @type {Document | null} */
  let defaultDoc = null;
  /** @type {LiveAnnouncer | null} */
  let defaultInstance = null;

  /**
   * @param {string} message
   * @param {AnnounceOptions} [options]
   * @returns {boolean}
   */
  function announce(message, options) {
    const doc = typeof document !== 'undefined' ? document : null;
    if (!doc) return false;
    if (!defaultInstance || defaultDoc !== doc) {
      defaultDoc = doc;
      defaultInstance = createLiveAnnouncer({ doc });
    }
    return defaultInstance.announce(message, options);
  }

  return { createLiveAnnouncer, announce };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = whaleLiveAnnouncer;
}
if (typeof window !== 'undefined') {
  (/** @type {Window & { whaleLiveAnnouncer?: WhaleLiveAnnouncer }} */ (window)).whaleLiveAnnouncer = whaleLiveAnnouncer;
}
if (typeof globalThis !== 'undefined') {
  (/** @type {typeof globalThis & { whaleLiveAnnouncer?: WhaleLiveAnnouncer }} */ (globalThis)).whaleLiveAnnouncer = whaleLiveAnnouncer;
}
