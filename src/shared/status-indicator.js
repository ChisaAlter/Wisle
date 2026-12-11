'use strict';

// Shared semantic status indicator primitives for desktop shell surfaces.
// Keeps an in-place ESM mirror at mobile/web/ui/status-indicator.js because
// the mobile SPA deploy only uploads files under mobile/web/. Both copies are
// contract-tested together by src/shared/status-indicator.test.js and
// src/shared/ui-hygiene.test.js so they cannot drift.

const whaleStatus = (() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /**
   * @typedef {'done' | 'active' | 'pending' | 'ok' | 'error' | 'warn' | 'run' | 'wait'} StatusState
   * @typedef {{ tag: string, attrs: Record<string, string> }} SvgPrimitive
   * @typedef {{ state: StatusState, label: string, glyphKey: string, shapes: SvgPrimitive[] }} StatusMeta
   */

  /** @type {Record<string, StatusState>} */
  const STATE_ALIASES = {
    done: 'done',
    completed: 'done',
    active: 'active',
    now: 'active',
    current: 'active',
    pending: 'pending',
    stopped: 'pending',
    idle: 'pending',
    ok: 'ok',
    success: 'ok',
    error: 'error',
    fail: 'error',
    failed: 'error',
    warn: 'warn',
    warning: 'warn',
    run: 'run',
    running: 'run',
    wait: 'wait',
    waiting: 'wait',
  };

  /** @type {Record<StatusState, StatusMeta>} */
  const STATUS_DEFS = {
    done: {
      state: 'done',
      label: '已完成',
      glyphKey: 'check',
      shapes: [
        {
          tag: 'path',
          attrs: {
            d: 'M3.5 8.5l3 3 6-6.5',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '2',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
          },
        },
      ],
    },
    active: {
      state: 'active',
      label: '进行中',
      glyphKey: 'double-ring',
      shapes: [
        {
          tag: 'circle',
          attrs: {
            cx: '8',
            cy: '8',
            r: '6',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.8',
          },
        },
        {
          tag: 'circle',
          attrs: {
            cx: '8',
            cy: '8',
            r: '2.5',
            fill: 'currentColor',
          },
        },
      ],
    },
    pending: {
      state: 'pending',
      label: '待开始',
      glyphKey: 'hollow-circle',
      shapes: [
        {
          tag: 'circle',
          attrs: {
            cx: '8',
            cy: '8',
            r: '5.5',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.6',
          },
        },
      ],
    },
    ok: {
      state: 'ok',
      label: '成功',
      glyphKey: 'check',
      shapes: [
        {
          tag: 'path',
          attrs: {
            d: 'M3.5 8.5l3 3 6-6.5',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '2',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
          },
        },
      ],
    },
    error: {
      state: 'error',
      label: '错误',
      glyphKey: 'cross',
      shapes: [
        {
          tag: 'path',
          attrs: {
            d: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '2',
            'stroke-linecap': 'round',
          },
        },
      ],
    },
    warn: {
      state: 'warn',
      label: '警告',
      glyphKey: 'triangle-alert',
      shapes: [
        {
          tag: 'path',
          attrs: {
            d: 'M8 2.2L14.2 13.2H1.8Z',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.5',
            'stroke-linejoin': 'round',
          },
        },
        {
          tag: 'path',
          attrs: {
            d: 'M8 6.2v3.1M8 11.3h.01',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.6',
            'stroke-linecap': 'round',
          },
        },
      ],
    },
    run: {
      state: 'run',
      label: '运行中',
      glyphKey: 'pulse-ring',
      shapes: [
        {
          tag: 'path',
          attrs: {
            d: 'M8 2.2a5.8 5.8 0 1 1-4.9 2.7',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.8',
            'stroke-linecap': 'round',
          },
        },
        {
          tag: 'circle',
          attrs: {
            cx: '8',
            cy: '8',
            r: '2',
            fill: 'currentColor',
          },
        },
      ],
    },
    wait: {
      state: 'wait',
      label: '等待中',
      glyphKey: 'clock',
      shapes: [
        {
          tag: 'circle',
          attrs: {
            cx: '8',
            cy: '8',
            r: '5.8',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.6',
          },
        },
        {
          tag: 'path',
          attrs: {
            d: 'M8 4.8V8l2.3 1.5',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.6',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
          },
        },
      ],
    },
  };

  /** @type {readonly StatusState[]} */
  const STATUS_STATES = Object.freeze(['done', 'active', 'pending', 'ok', 'error', 'warn', 'run', 'wait']);

  /**
   * Resolve a semantic state string (including aliases such as `running` or `stopped`)
   * to its canonical StatusMeta entry.
   * @param {string} state
   * @returns {StatusMeta}
   */
  function getStatusMeta(state) {
    const key = STATE_ALIASES[String(state || '').toLowerCase()] || 'pending';
    return STATUS_DEFS[key];
  }

  /**
   * Build an inline SVG glyph for a semantic status state.
   * Always marked `aria-hidden="true"` so screen readers announce the
   * accompanying accessible text or ARIA label rather than raw SVG primitives.
   * @param {string} state
   * @param {{ size?: number, className?: string }} [options]
   * @returns {SVGElement}
   */
  function createStatusGlyph(state, options = {}) {
    const meta = getStatusMeta(state);
    const size = Number.isFinite(options.size) ? Number(options.size) : 14;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('data-glyph', meta.glyphKey);
    if (options.className) {
      svg.setAttribute('class', options.className);
    }
    for (const shape of meta.shapes) {
      const child = document.createElementNS(SVG_NS, shape.tag);
      for (const [k, v] of Object.entries(shape.attrs)) {
        child.setAttribute(k, v);
      }
      svg.appendChild(child);
    }
    return svg;
  }

  /**
   * Build a status indicator span containing a non-color SVG glyph and
   * accessible text (either visible or exposed via `role="img"` + `aria-label`).
   * @param {string} state
   * @param {{ className?: string, label?: string, showLabel?: boolean, size?: number, decorative?: boolean }} [options]
   * @returns {HTMLSpanElement}
   */
  function createStatusIndicator(state, options = {}) {
    const meta = getStatusMeta(state);
    const label = options.label || meta.label;
    const el = document.createElement('span');
    el.setAttribute('class', ['status-indicator', options.className || ''].filter(Boolean).join(' '));
    el.setAttribute('data-status', meta.state);
    el.appendChild(createStatusGlyph(meta.state, { size: options.size }));
    if (options.showLabel) {
      const text = document.createElement('span');
      text.setAttribute('class', 'status-indicator-label');
      text.appendChild(document.createTextNode(label));
      el.appendChild(text);
    } else if (options.decorative) {
      el.setAttribute('aria-hidden', 'true');
    } else {
      el.setAttribute('role', 'img');
      el.setAttribute('aria-label', label);
    }
    return el;
  }

  return {
    STATUS_STATES,
    getStatusMeta,
    createStatusGlyph,
    createStatusIndicator,
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = whaleStatus;
}
if (typeof window !== 'undefined') {
  (/** @type {Window & { whaleStatus?: typeof whaleStatus }} */ (window)).whaleStatus = whaleStatus;
}
if (typeof globalThis !== 'undefined') {
  (/** @type {typeof globalThis & { whaleStatus?: typeof whaleStatus }} */ (globalThis)).whaleStatus = whaleStatus;
}
