(() => {
  // window.whaleDom is injected ahead of this script by src/main/chrome.js.
  const { h, mount } = /** @type {import('../shared/dom.js')} */ (
    (/** @type {Window & { whaleDom?: import('../shared/dom.js') }} */ (window)).whaleDom);
  const STYLE_ID = 'dshd-shell-integrated-chrome';
  const CONTROLS_ID = 'dshd-shell-controls';
  const CONTROL_WIDTH = 28;
  const CONTROL_HEIGHT = 28;
  const CONTROL_GAP = 4;
  const FRAME_CANVAS_ID = 'dshd-frame-canvas';
  const FRAME_RING_ID = 'dshd-frame-ring';
  const EDGE = 8;
  const EDGE_Y = 6;
  const CLUSTER = 8;
  /** Unified top chrome height (40px) across Tabs and Classic modes so the no-drag plate covers drag padding around the window controls and clears Win32 HTTOP. */
  const CAPTION_HEIGHT = 40;
  const isDesktopTabsMode = () => document.documentElement.dataset.desktopTabs !== 'false';
  /** Transparent-window silhouette radius; every injected layer that draws the
      rounded edge shares this value outside the native Windows frame. */
  const FRAME_RADIUS = 20;
  const PLATFORM = document.documentElement.dataset.platform;
  const NATIVE_MAC_CONTROLS = PLATFORM === 'darwin';
  const IS_WINDOWS = PLATFORM === 'win32';
  // Windows WCO plan A (top 10, right 12, 28x28, gap 4, 40px caption) keeps vertical padding symmetric (10px === 10px)
  // via flex-start alignment so pt <= pb holds; CLUSTER (8px) left reservation inside the plate is preserved by windowControlsRight().
  const WCO_EDGE_X = IS_WINDOWS ? 12 : EDGE;
  const WCO_EDGE_Y = IS_WINDOWS ? 10 : EDGE_Y;
  const WCO_ALIGN_ITEMS = IS_WINDOWS ? 'flex-start' : 'center';
  const isNativeWindowFrame = () => document.documentElement.hasAttribute('data-native-window-frame');
  const ROOT_THEME_ATTRS = ['data-dsh-theme', 'data-dsh-skin', 'data-dsh-backdrop', 'data-desktop-tabs', 'data-dsh-minimal', 'lang'];
  const BODY_THEME_ATTRS = ['data-ds-dark-theme', 'style'];

  const iconMin = () => h('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' },
    h('line', { x1: '2', y1: '6', x2: '10', y2: '6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round' }));
  const iconMax = () => h('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' },
    h('rect', { x: '2.2', y: '2.2', width: '7.6', height: '7.6', rx: '1.6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4' }));
  const iconRestore = () => h('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' },
    h('rect', { x: '3.4', y: '2.2', width: '6.2', height: '6.2', rx: '1.4', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4' }),
    h('rect', { x: '2.2', y: '3.6', width: '6.2', height: '6.2', rx: '1.4', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4' }));
  const iconClose = () => h('svg', { viewBox: '0 0 12 12', 'aria-hidden': 'true' },
    h('path', { d: 'M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4', 'stroke-linecap': 'round' }));

  /**
   * Localized accessible labels for the native window-control buttons covering
   * all 8 built-in locales (`zh`, `en`, `ja`, `es`, `fr`, `de`, `ru`, `pt`)
   * plus Traditional Chinese (`zh-hant`).
   * @type {Record<string, { minimize: string, maximize: string, restore: string, close: string }>}
   */
  const CONTROL_LABELS_BY_LOCALE = {
    zh: { minimize: '最小化', maximize: '最大化', restore: '还原', close: '关闭' },
    'zh-hant': { minimize: '最小化', maximize: '最大化', restore: '還原', close: '關閉' },
    en: { minimize: 'Minimize', maximize: 'Maximize', restore: 'Restore', close: 'Close' },
    ja: { minimize: '最小化', maximize: '最大化', restore: '元に戻す', close: '閉じる' },
    es: { minimize: 'Minimizar', maximize: 'Maximizar', restore: 'Restaurar', close: 'Cerrar' },
    fr: { minimize: 'Réduire', maximize: 'Agrandir', restore: 'Restaurer', close: 'Fermer' },
    de: { minimize: 'Minimieren', maximize: 'Maximieren', restore: 'Wiederherstellen', close: 'Schließen' },
    ru: { minimize: 'Свернуть', maximize: 'Развернуть', restore: 'Восстановить', close: 'Закрыть' },
    pt: { minimize: 'Minimizar', maximize: 'Maximizar', restore: 'Restaurar', close: 'Fechar' },
  };

  function resolveControlLocaleKey() {
    const raw = String(document.documentElement.getAttribute?.('lang') || document.documentElement.lang || '').trim().toLowerCase().replace(/_/g, '-');
    if (!raw) return 'zh';
    if (raw === 'zh-tw' || raw === 'zh-hk' || raw === 'zh-mo' || raw.startsWith('zh-hant')) {
      return 'zh-hant';
    }
    const base = raw.split('-')[0];
    return Object.prototype.hasOwnProperty.call(CONTROL_LABELS_BY_LOCALE, base) ? base : 'en';
  }

  function controlLabels() {
    const langKey = resolveControlLocaleKey();
    const entry = CONTROL_LABELS_BY_LOCALE[langKey] || CONTROL_LABELS_BY_LOCALE.en;
    return {
      langKey,
      minimize: entry.minimize,
      maximize: entry.maximize,
      restore: entry.restore,
      close: entry.close,
    };
  }

  /** @param {number} value */
  function hexByte(value) {
    return Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');
  }

  /** @param {string | undefined} token */
  function parseAlpha(token) {
    if (token === undefined) return 1;
    const clean = token.trim();
    const num = Number.parseFloat(clean.endsWith('%') ? clean.slice(0, -1) : clean);
    return Number.isFinite(num) ? (clean.endsWith('%') ? num / 100 : num) : 1;
  }

  /**
   * @param {number} h
   * @param {number} s
   * @param {number} l
   */
  function hslToRgb(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const hp = (((h % 360) + 360) % 360) / 60;
    const x = c * (1 - Math.abs((hp % 2) - 1));
    let [r, g, b] = [0, 0, 0];
    if (hp < 1) [r, g] = [c, x];
    else if (hp < 2) [r, g] = [x, c];
    else if (hp < 3) [g, b] = [c, x];
    else if (hp < 4) [g, b] = [x, c];
    else if (hp < 5) [r, b] = [x, c];
    else [r, b] = [c, x];
    const m = l - c / 2;
    return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
  }

  /** @param {string} raw */
  function parseHexColor(raw) {
    if ((raw.length === 3 || raw.length === 4) && /^[0-9a-f]{3,4}$/.test(raw) && !(raw.length === 4 && raw[3] === '0')) {
      return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`;
    }
    if ((raw.length === 6 || raw.length === 8) && /^[0-9a-f]{6,8}$/.test(raw) && !(raw.length === 8 && raw.slice(6, 8) === '00')) {
      return `#${raw.slice(0, 6)}`;
    }
    return '';
  }

  /** @param {number} linear */
  function linearSrgbToByte(linear) {
    const c = Math.max(0, Math.min(1, linear));
    return hexByte((c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055) * 255);
  }

  /** @param {string} value */
  function parseRgbColor(value) {
    const m = value.match(/^rgba?\(\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
    if (!m || parseAlpha(m[4]) <= 0) return '';
    const ch = (/** @type {string} */ t) => (t.endsWith('%') ? (Number.parseFloat(t) / 100) * 255 : Number.parseFloat(t));
    const [r, g, b] = [ch(m[1]), ch(m[2]), ch(m[3])];
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? '' : `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
  }

  /** @param {string} value */
  function parseHslColor(value) {
    const m = value.match(/^hsla?\(\s*(-?[\d.]+)(?:deg)?\s*[, ]\s*([\d.]+)%\s*[, ]\s*([\d.]+)%(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
    if (!m || parseAlpha(m[4]) <= 0) return '';
    const [r, g, b] = hslToRgb(
      Number.parseFloat(m[1]),
      Math.max(0, Math.min(1, Number.parseFloat(m[2]) / 100)),
      Math.max(0, Math.min(1, Number.parseFloat(m[3]) / 100)),
    );
    return `#${hexByte(r)}${hexByte(g)}${hexByte(b)}`;
  }

  /** @param {string} value */
  function parseColorSrgb(value) {
    const m = value.match(/^color\(\s*(srgb|srgb-linear)\s+(-?[\d.]+%?)\s+(-?[\d.]+%?)\s+(-?[\d.]+%?)(?:\s*\/\s*([\d.]+%?))?\s*\)$/);
    if (!m || parseAlpha(m[5]) <= 0) return '';
    const ch = (/** @type {string} */ t) => (t.endsWith('%') ? Number.parseFloat(t) / 100 : Number.parseFloat(t));
    const [r, g, b] = [ch(m[2]), ch(m[3]), ch(m[4])];
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return '';
    return m[1] === 'srgb-linear'
      ? `#${linearSrgbToByte(r)}${linearSrgbToByte(g)}${linearSrgbToByte(b)}`
      : `#${hexByte(r * 255)}${hexByte(g * 255)}${hexByte(b * 255)}`;
  }

  /** @param {string} value */
  function parseOklchColor(value) {
    const m = value.match(/^oklch\(\s*(-?[\d.]+%?)\s+(-?[\d.]+%?)\s+(-?[\d.]+(?:deg|rad|grad|turn)?|none)(?:\s*\/\s*([\d.]+%?))?\s*\)$/);
    if (!m || parseAlpha(m[4]) <= 0) return '';
    const L = m[1].endsWith('%') ? Number.parseFloat(m[1]) / 100 : Number.parseFloat(m[1]);
    const C = m[2].endsWith('%') ? (Number.parseFloat(m[2]) / 100) * 0.4 : Number.parseFloat(m[2]);
    const hTok = m[3];
    const H = hTok === 'none' ? 0
      : hTok.endsWith('rad') ? (Number.parseFloat(hTok) * 180) / Math.PI
      : hTok.endsWith('turn') ? Number.parseFloat(hTok) * 360
      : hTok.endsWith('grad') ? Number.parseFloat(hTok) * 0.9
      : Number.parseFloat(hTok);
    if (Number.isNaN(L) || Number.isNaN(C) || Number.isNaN(H)) return '';
    const rad = (H * Math.PI) / 180;
    const [a, b, cL] = [Math.max(0, C) * Math.cos(rad), Math.max(0, C) * Math.sin(rad), Math.max(0, Math.min(1, L))];
    const [l_, m_, s_] = [cL + 0.3963377774 * a + 0.2158037573 * b, cL - 0.1055613458 * a - 0.0638541728 * b, cL - 0.0894841775 * a - 1.2914855480 * b];
    const [l, mn, s] = [l_ ** 3, m_ ** 3, s_ ** 3];
    return `#${linearSrgbToByte(+4.0767416621 * l - 3.3077115913 * mn + 0.2309699292 * s)}${linearSrgbToByte(-1.2684380046 * l + 2.6097574011 * mn - 0.3413193965 * s)}${linearSrgbToByte(-0.0041960863 * l - 0.7034186147 * mn + 1.7076147010 * s)}`;
  }

  /** @param {string} value */
  function parseColorFn(value) {
    return parseRgbColor(value) || parseHslColor(value) || parseColorSrgb(value) || parseOklchColor(value);
  }

  /**
   * Pure JS CSS color -> `#rrggbb` parser (zero offscreen canvas allocation).
   * @param {unknown} input
   */
  function toHex(input) {
    if (!input) return '';
    const value = String(input).trim().toLowerCase();
    if (!value || value === 'transparent' || value === 'none') return '';
    if (value === 'white') return '#ffffff';
    if (value === 'black') return '#000000';
    if (value.startsWith('#')) return parseHexColor(value.slice(1));
    if (value.startsWith('color-mix(')) {
      const hexMatch = value.match(/#[0-9a-f]{3,8}\b/);
      if (hexMatch) return parseHexColor(hexMatch[0].slice(1));
      const fnMatch = value.match(/(?:rgb|hsl)a?\([^)]+\)|color\([^)]+\)|oklch\([^)]+\)/);
      if (fnMatch) return parseColorFn(fnMatch[0]);
    }
    return parseColorFn(value);
  }

  /**
   * @param {CSSStyleDeclaration | null | undefined} style
   * @param {string} tokenName
   */
  function resolveTokenHex(style, tokenName) {
    if (!style || typeof style.getPropertyValue !== 'function') return '';
    let current = String(style.getPropertyValue(tokenName) || '').trim();
    for (let hop = 0; hop < 4; hop += 1) {
      const exact = /^var\(\s*(--[\w-]+)\s*(?:,[^)]+)?\)$/.exec(current)?.[1];
      if (exact) {
        current = String(style.getPropertyValue(exact) || '').trim();
        continue;
      }
      const embedded = /var\(\s*(--[\w-]+)\s*(?:,[^)]+)?\)/.exec(current);
      if (!embedded) break;
      const resolved = String(style.getPropertyValue(embedded[1]) || '').trim();
      if (!resolved) break;
      current = current.replace(embedded[0], resolved);
    }
    return toHex(current);
  }

  /** @param {Element | null} target */
  function readElementOrTokenBg(target) {
    if (!target) return '';
    const style = getComputedStyle(target);
    return toHex(style?.backgroundColor)
      || resolveTokenHex(style, '--dsw-alias-bg-base')
      || resolveTokenHex(style, '--dsh-panel-elevated-bg')
      || resolveTokenHex(style, '--dsw-alias-bg-layer-1');
  }

  /** @param {Element | null} [el] */
  function opaqueBg(el) {
    const targetBg = readElementOrTokenBg(el || document.body || document.documentElement);
    if (targetBg) {
      return targetBg;
    }
    const frameCanvas = document.getElementById(FRAME_CANVAS_ID);
    if (frameCanvas) {
      const canvasHex = toHex(getComputedStyle(frameCanvas)?.backgroundColor);
      if (canvasHex) {
        return canvasHex;
      }
    }
    const rootBg = readElementOrTokenBg(document.documentElement);
    if (rootBg) {
      return rootBg;
    }
    if (document.body?.hasAttribute('data-ds-dark-theme') || document.documentElement?.getAttribute('data-theme') === 'dark') {
      return '#151517';
    }
    return '#ffffff';
  }

  function windowControlsRight() {
    return NATIVE_MAC_CONTROLS ? EDGE : WCO_EDGE_X + CONTROL_WIDTH * 3 + CONTROL_GAP * 2 + CLUSTER;
  }

  function ensureStyle() {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      document.documentElement.appendChild(style);
    }
    const css = `
      :root {
        --dshd-wco-controls: ${windowControlsRight()}px;
        --dshd-wco-caption: ${CAPTION_HEIGHT}px;
        --dsh-frame-top-clearance: ${CAPTION_HEIGHT}px;
        --dsh-frame-overlay-top: calc(var(--dsh-frame-top-clearance) + 20px);
      }
      html[data-fullscreen] {
        --dsh-frame-overlay-top: 20px;
      }
      #${CONTROLS_ID} {
        position: fixed;
        top: 0;
        right: 0;
        z-index: 2147483647;
        box-sizing: border-box;
        display: ${NATIVE_MAC_CONTROLS ? 'none' : 'flex'};
        align-items: ${WCO_ALIGN_ITEMS};
        justify-content: flex-end;
        gap: ${CONTROL_GAP}px;
        width: ${windowControlsRight()}px;
        height: ${CAPTION_HEIGHT}px;
        padding: ${WCO_EDGE_Y}px ${WCO_EDGE_X}px;
        background: transparent;
        pointer-events: auto;
        user-select: none;
        -webkit-app-region: no-drag;
      }
      #${CONTROLS_ID} button {
        width: ${CONTROL_WIDTH}px;
        height: ${CONTROL_HEIGHT}px;
        flex: none;
        margin: 0;
        padding: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: var(--dsh-ctrl-radius, 8px);
        background: transparent;
        color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
        cursor: pointer;
        pointer-events: auto;
        -webkit-app-region: no-drag;
        transition:
          background-color var(--ds-duration-micro, 140ms) var(--ds-ease-spring-smooth, ease),
          color var(--ds-duration-micro, 140ms) var(--ds-ease-spring-smooth, ease),
          transform var(--ds-duration-instant, 80ms) var(--ds-ease-micro-press, ease);
      }
      #${CONTROLS_ID} button svg {
        width: 12px;
        height: 12px;
        display: block;
        pointer-events: none;
      }
      html[data-dsh-backdrop="acrylic"] #${CONTROLS_ID} button,
      html[data-dsh-backdrop="crystal"] #${CONTROLS_ID} button {
        color: var(--dsw-alias-label-primary);
      }
      @media (hover: hover) {
        #${CONTROLS_ID} button:hover {
          background: var(--dsw-alias-interactive-bg-hover);
          color: var(--dsw-alias-label-primary);
        }
        #${CONTROLS_ID} button[data-act="close"]:hover {
          background: #e81123;
          color: #fff;
        }
      }
      #${CONTROLS_ID} button:active {
        background: var(--dsw-alias-interactive-bg-active);
        transform: scale(0.93);
      }
      #${CONTROLS_ID} button[data-act="close"]:active {
        background: #c50f1f;
        color: #fff;
      }
      #${CONTROLS_ID} button:focus-visible {
        outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
        outline-offset: -2px;
      }
      @media (prefers-reduced-motion: reduce) {
        #${CONTROLS_ID} button {
          transition: none;
        }
        #${CONTROLS_ID} button:active {
          transform: none;
        }
      }
      /* The conversation-header corner seat hosts only the duplicate right-panel
         expander; collapsing both directly avoids reverse subtree invalidation. */
      [data-sidebar-right-expand],
      [data-conversation-header-corner] {
        display: none !important;
      }
      /* Transparent-window silhouette: the page itself draws the rounded
         outer frame. html/body stay transparent so nothing paints the
         native corners; #dshd-frame-canvas supplies the interior surface
         color inside the rounded clip, and the fixed wallpaper layer gets
         its own matching radius (fixed elements escape body's overflow clip).
         The window silhouette opts out of the client-wide squircle
         (corner-shape: superellipse(1.5)) — the shell frame keeps the plain
         circular arc a desktop window is expected to have. */
      html, body {
        background: transparent !important;
      }
      html {
        /* Without this, body's overflow:hidden propagates to the viewport
           and body computes to visible — the rounded clip would silently
           never apply to in-flow descendants. */
        overflow: hidden;
      }
      body {
        /* relative so absolutely-positioned descendants (frame canvas,
           overlay layers) use body as containing block and fall inside the
           rounded overflow clip — a static body would let them escape it. */
        position: relative;
        border-radius: ${FRAME_RADIUS}px;
        corner-shape: round;
        overflow: hidden;
      }
      #${FRAME_CANVAS_ID} {
        position: absolute;
        inset: 0;
        z-index: -1;
        background: var(--dsw-alias-bg-base);
        border-radius: ${FRAME_RADIUS}px;
        corner-shape: round;
        pointer-events: none;
      }
      html[data-window-material-supported][data-dsh-backdrop="acrylic"] #${FRAME_CANVAS_ID},
      html[data-window-crystal-supported][data-dsh-backdrop="crystal"] #${FRAME_CANVAS_ID} {
        background: transparent;
      }
      #dsh-wallpaper {
        border-radius: ${FRAME_RADIUS}px;
        corner-shape: round;
        overflow: hidden;
      }
      /* A hairline ring just inside the silhouette anchors the rounded edge:
         the bare alpha-AA edge reads as blur on a transparent window. A real
         element (not body::after) keeps the ring immune to client stylesheets
         claiming body's pseudo-elements, and lets the self-heal observer
         watch it by id like the other chrome nodes. */
      #${FRAME_RING_ID} {
        position: fixed;
        inset: 0;
        border-radius: ${FRAME_RADIUS}px;
        corner-shape: round;
        box-shadow: inset 0 0 0 var(--dsh-window-hairline, 1px) var(--dsh-window-ring, var(--dsw-alias-border-l2)), inset 0 1px 0 var(--dsh-frame-ring-highlight, transparent);
        pointer-events: none;
        z-index: 2147483646;
      }
      html[data-window-maximized] body,
      html[data-window-maximized] #dsh-wallpaper,
      html[data-window-maximized] #${FRAME_CANVAS_ID},
      html[data-fullscreen] body,
      html[data-fullscreen] #dsh-wallpaper,
      html[data-fullscreen] #${FRAME_CANVAS_ID} {
        border-radius: 0;
      }
      html[data-fullscreen] #${FRAME_RING_ID},
      html[data-window-maximized] #${FRAME_RING_ID} {
        display: none;
      }
      /* Opaque native Win11 DWM frame: let DWM own the single anti-aliased corner
         pass and keep html/body opaque in solid mode for flicker-free DirectFlip.
         Effect backdrops (gradient/wallpaper/acrylic/crystal) clear html/body to
         transparent so wallpaper.css / native DWM materials own the canvas cleanly. */
      html[data-native-window-frame],
      html[data-native-window-frame] body {
        background: var(--dsw-alias-bg-base) !important;
      }
      html[data-native-window-frame][data-dsh-backdrop="gradient"],
      html[data-native-window-frame][data-dsh-backdrop="gradient"] body,
      html[data-native-window-frame][data-dsh-backdrop="wallpaper"],
      html[data-native-window-frame][data-dsh-backdrop="wallpaper"] body,
      html[data-native-window-frame][data-dsh-backdrop="acrylic"],
      html[data-native-window-frame][data-dsh-backdrop="acrylic"] body,
      html[data-native-window-frame][data-dsh-backdrop="crystal"],
      html[data-native-window-frame][data-dsh-backdrop="crystal"] body {
        background: transparent !important;
      }
      html[data-native-window-frame] body,
      html[data-native-window-frame] #dsh-wallpaper {
        border-radius: 0;
      }
      html[data-native-window-frame] #${FRAME_CANVAS_ID},
      html[data-native-window-frame] #${FRAME_RING_ID} {
        display: none;
      }
    `;
    if (style.textContent !== css) {
      style.textContent = css;
    }
  }

  function ensureFrameCanvas() {
    if (isNativeWindowFrame() || !document.body || document.getElementById(FRAME_CANVAS_ID)) {
      return;
    }
    const el = document.createElement('div');
    el.id = FRAME_CANVAS_ID;
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('data-window-decoration', '');
    document.body.appendChild(el);
  }

  function ensureFrameRing() {
    if (isNativeWindowFrame() || !document.body || document.getElementById(FRAME_RING_ID)) {
      return;
    }
    const el = document.createElement('div');
    el.id = FRAME_RING_ID;
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('data-window-decoration', '');
    // Inside body: the --dsw-alias-* tokens are defined on body (light/dark
    // tables), so a ring sibling to body would only ever see the fallback.
    // position:fixed still escapes body's rounded overflow clip.
    document.body.appendChild(el);
  }

  function ensureControls() {
    ensureFrameCanvas();
    ensureFrameRing();
    let host = document.getElementById(CONTROLS_ID);
    if (host) {
      return host;
    }
    const labels = controlLabels();
    host = document.createElement('div');
    host.id = CONTROLS_ID;
    host.dataset.lang = labels.langKey;
    mount(host, ...(NATIVE_MAC_CONTROLS ? [] : [
      h('button', { type: 'button', 'data-act': 'minimize', 'aria-label': labels.minimize }, iconMin()),
      h('button', { type: 'button', 'data-act': 'maximize', 'aria-label': labels.maximize }, iconMax()),
      h('button', { type: 'button', 'data-act': 'close', 'aria-label': labels.close }, iconClose()),
    ]));
    const dispatch = (event) => {
      if (event.type === 'pointerdown' && event.button !== 0) {
        return;
      }
      const button = event.target.closest('[data-act]');
      if (!button || !window.shell || typeof window.shell.windowAction !== 'function') {
        return;
      }
      const act = button.dataset.act;
      if (event.type === 'pointerdown') {
        if (act === 'close') {
          // Defer destructive close action until click completes on pointer release.
          event.stopPropagation();
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        // Windows ignores minimize on a caption-classified press; trigger it once on click completion instead.
        if (act !== 'minimize' || !IS_WINDOWS) window.shell.windowAction(act);
        return;
      }
      // Windows minimize fires on click (pointer release on the button, or keyboard/AT detail 0); release off the button never targets it.
      if (act === 'close' || event.detail === 0 || (IS_WINDOWS && act === 'minimize')) window.shell.windowAction(act);
    };
    host.addEventListener('pointerdown', dispatch);
    host.addEventListener('click', dispatch);
    (document.body || document.documentElement).appendChild(host);
    return host;
  }

  /** @param {any} styleObj @param {string} key @param {string} value */
  function setStyleProp(styleObj, key, value) {
    if (styleObj[key] !== value) {
      styleObj[key] = value;
    }
  }

  /** @param {string} name @param {string} value */
  function setCssVar(name, value) {
    const winAny = /** @type {any} */ (window);
    const cache = winAny.__dshShellCssVars || (winAny.__dshShellCssVars = {});
    if (cache[name] !== value) {
      cache[name] = value;
      document.documentElement.style.setProperty(name, value);
    }
  }

  /** @param {Element} el @param {string} name @param {boolean} active */
  function setToggleAttr(el, name, active) {
    const present = el.hasAttribute(name);
    if (active) {
      if (!present) el.setAttribute(name, '');
    } else if (present) {
      el.removeAttribute(name);
    }
  }

  /** @param {Element | null} el @param {string} name @param {string} value */
  function setAttrIfChanged(el, name, value) {
    if (el && el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
    }
  }

  /** @param {HTMLElement} host */
  function placeControls(host) {
    setStyleProp(host.style, 'top', '0px');
    setStyleProp(host.style, 'right', '0px');
    setStyleProp(host.style, 'width', `${windowControlsRight()}px`);
    setStyleProp(host.style, 'height', `${CAPTION_HEIGHT}px`);
    setStyleProp(host.style, 'gap', `${CONTROL_GAP}px`);
    setStyleProp(host.style, 'padding', `${WCO_EDGE_Y}px ${WCO_EDGE_X}px`);
    setStyleProp(host.style, 'alignItems', WCO_ALIGN_ITEMS);
  }

  /** @param {HTMLElement} host @param {boolean} maximized */
  function applyControlTheme(host, maximized) {
    const labels = controlLabels();
    const langChanged = host.dataset.lang !== labels.langKey;
    if (langChanged) {
      host.dataset.lang = labels.langKey;
      setAttrIfChanged(host.querySelector('[data-act="minimize"]'), 'aria-label', labels.minimize);
      setAttrIfChanged(host.querySelector('[data-act="close"]'), 'aria-label', labels.close);
    }
    const maxBtn = /** @type {HTMLElement | null} */ (host.querySelector('[data-act="maximize"]'));
    if (!maxBtn) {
      return;
    }
    const mode = maximized ? 'restore' : 'maximize';
    if (maxBtn.dataset.mode !== mode) {
      maxBtn.dataset.mode = mode;
      mount(maxBtn, maximized ? iconRestore() : iconMax());
      setAttrIfChanged(maxBtn, 'aria-label', maximized ? labels.restore : labels.maximize);
    } else if (langChanged) {
      setAttrIfChanged(maxBtn, 'aria-label', maximized ? labels.restore : labels.maximize);
    }
  }

  function reportChromeBg() {
    const sample = { bg: opaqueBg(document.body), desktopTabs: isDesktopTabsMode() };
    const winAny = /** @type {any} */ (window);
    if (
      (sample.bg !== winAny.__dshShellLastBg || sample.desktopTabs !== winAny.__dshShellLastDesktopTabs)
      && window.shell
      && typeof window.shell.reportChrome === 'function'
    ) {
      winAny.__dshShellLastBg = sample.bg;
      winAny.__dshShellLastDesktopTabs = sample.desktopTabs;
      window.shell.reportChrome(sample);
    }
    return sample;
  }

  function measure(reportBg = false) {
    setCssVar('--dsh-window-hairline', `${1 / (window.devicePixelRatio || 1)}px`);
    ensureStyle();
    const host = ensureControls();
    placeControls(host);
    setCssVar('--dshd-wco-controls', `${windowControlsRight()}px`);
    setCssVar('--dshd-wco-caption', `${CAPTION_HEIGHT}px`);
    const winAny = /** @type {any} */ (window);
    winAny.__dshShellLastMeasuredTabs = document.documentElement.dataset.desktopTabs;
    setToggleAttr(document.documentElement, 'data-window-maximized', Boolean(window.__dshShellMaximized));
    setToggleAttr(document.documentElement, 'data-fullscreen', Boolean(winAny.__dshShellFullscreen));
    applyControlTheme(host, Boolean(window.__dshShellMaximized));
    return reportBg ? reportChromeBg() : { bg: winAny.__dshShellLastBg || '' };
  }

  function syncThemeChrome() {
    const winAny = /** @type {any} */ (window);
    if (document.documentElement.dataset.desktopTabs !== winAny.__dshShellLastMeasuredTabs) {
      winAny.__dshShellLastMeasuredTabs = document.documentElement.dataset.desktopTabs;
      measure(true);
      return;
    }
    const host = document.getElementById(CONTROLS_ID);
    if (host) {
      applyControlTheme(host, Boolean(winAny.__dshShellMaximized));
    }
    reportChromeBg();
  }

  if (!window.__dshShellChromeBound) {
    window.__dshShellChromeBound = true;
    let timer = 0;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(measure, 80);
    };
    let themeTimer = 0;
    let themeRaf = 0;
    const scheduleThemeSync = () => {
      window.clearTimeout(themeTimer);
      if (themeRaf && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(themeRaf);
        themeRaf = 0;
      }
      themeTimer = window.setTimeout(() => {
        themeTimer = 0;
        if (typeof window.requestAnimationFrame === 'function') {
          themeRaf = window.requestAnimationFrame(() => {
            themeRaf = 0;
            syncThemeChrome();
          });
        } else {
          syncThemeChrome();
        }
      }, 40);
    };
    window.addEventListener('resize', schedule);
    const watchDpr = () => {
      if (typeof window.matchMedia !== 'function') return;
      const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      const onDpr = () => { schedule(); watchDpr(); };
      mq.addEventListener?.('change', onDpr, { once: true });
    };
    watchDpr();
    // A page rebuild between navigations can drop the injected nodes; grow
    // them back instead of staying chromeless until the next re-assert.
    if (typeof MutationObserver === 'function') {
      /** @type {Element | null} */
      let observedHead = null;
      /** @type {Element | null} */
      let observedBody = null;
      const MANAGED_CHROME_IDS = new Set([STYLE_ID, CONTROLS_ID, FRAME_CANVAS_ID, FRAME_RING_ID]);
      /** @param {MutationRecord[]} records */
      const hasManagedNodeRemoval = (records) => {
        if (!Array.isArray(records) || records.length === 0) return true;
        for (let i = 0; i < records.length; i += 1) {
          const removed = records[i]?.removedNodes;
          if (!removed || removed.length === 0) continue;
          for (let j = 0; j < removed.length; j += 1) {
            const node = /** @type {Element | null} */ (removed[j]);
            if (node && typeof node.id === 'string' && MANAGED_CHROME_IDS.has(node.id)) {
              return true;
            }
          }
        }
        return false;
      };
      const healer = new MutationObserver((records) => {
        const structureChanged = (document.head || null) !== observedHead || (document.body || null) !== observedBody;
        if (structureChanged) {
          rebindHealer();
          rebindThemeObserver();
        }
        if (!structureChanged && !hasManagedNodeRemoval(records)) {
          return;
        }
        if (
          !document.getElementById(STYLE_ID)
          || !document.getElementById(CONTROLS_ID)
          || (!isNativeWindowFrame() && (
            !document.getElementById(FRAME_CANVAS_ID)
            || !document.getElementById(FRAME_RING_ID)
          ))
        ) {
          schedule();
        }
      });
      const themeObserver = new MutationObserver(scheduleThemeSync);
      const rebindHealer = () => {
        healer.disconnect();
        observedHead = document.head || null;
        observedBody = document.body || null;
        for (const target of new Set([document.documentElement, observedHead, observedBody])) {
          if (target) {
            healer.observe(target, { childList: true });
          }
        }
      };
      const rebindThemeObserver = () => {
        themeObserver.disconnect();
        if (document.documentElement) {
          themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ROOT_THEME_ATTRS,
          });
        }
        if (document.body) {
          themeObserver.observe(document.body, {
            attributes: true,
            attributeFilter: BODY_THEME_ATTRS,
          });
        }
      };
      rebindHealer();
      rebindThemeObserver();
    }
    if (window.shell && typeof window.shell.onWindowState === 'function') {
      window.shell.onWindowState((/** @type {any} */ state) => {
        window.__dshShellMaximized = Boolean(state && state.maximized);
        (/** @type {any} */ (window)).__dshShellFullscreen = Boolean(state && state.fullscreen);
        measure();
      });
    }
    // State pushes only arrive on transitions; a fresh document injected while
    // the window is already maximized would otherwise draw the rounded
    // silhouette until the next geometry event.
    if (window.shell && typeof window.shell.getWindowState === 'function') {
      Promise.resolve(window.shell.getWindowState()).then((state) => {
        window.__dshShellMaximized = Boolean(state && state.maximized);
        (/** @type {any} */ (window)).__dshShellFullscreen = Boolean(state && state.fullscreen);
        measure();
      }).catch((error) => { console.warn('[src/main/harness-chrome-inject.js] background operation failed', error); });
    }
    if (document.readyState && document.readyState !== 'complete') {
      window.addEventListener('load', () => {
        schedule();
        scheduleThemeSync();
      }, { once: true });
    }
  }

  return measure(true);
})();
