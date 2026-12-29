function applyDarkAttribute(dark) {
  document.documentElement.toggleAttribute('data-ds-dark-theme', dark);
  document.body?.toggleAttribute('data-ds-dark-theme', dark);
}

function isBootTheme() {
  return document.documentElement.hasAttribute('data-boot-theme');
}

function isOfficialShell() {
  return document.documentElement.getAttribute('data-shell-theme') === 'official';
}

function isTransparentWindow() {
  return document.documentElement.hasAttribute('data-shell-transparent-window');
}

const OVERRIDE_PROP_NAMES = [
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-layer-3',
  '--dsw-alias-card-fill',
  '--dsw-alias-card-fill-hover',
  '--dsw-alias-settings-card-fill',
  '--dsh-panel-card-bg',
  '--dsh-panel-elevated-surface-bg',
  '--dsw-alias-bg-module-platform',
  '--dsw-alias-markdown-code-block',
  '--dsh-codeblock-bg',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-primary-foreground',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-brand-primary',
  '--dsw-alias-button-primary-fill',
  '--dsw-alias-button-primary-hover',
  '--dsw-alias-state-business-primary',
  '--dsw-alias-button-info-fill',
  '--dsw-alias-switch-track-checked',
  '--dsw-alias-switch-thumb-checked',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-border-l3',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-interactive-bg-active',
  '--dsw-specific-input-major',
  '--dsw-specific-menu',
  '--dsw-specific-sidebar-fill',
  '--dsh-chrome-topbar-bg',
];

function clearWallpaperOverrides(root) {
  for (const name of OVERRIDE_PROP_NAMES) {
    root.style.removeProperty(name);
  }
  document.body?.style.removeProperty('background');
}

/**
 * Derive surface, card, elevated-surface, and codeblock tokens from a theme's base/ink pair.
 * @param {HTMLElement} root
 * @param {string} bg
 * @param {string} fg
 * @param {boolean} dark
 */
function applyDerivedSurfaceTokens(root, bg, fg, dark) {
  const layer1 = dark
    ? `color-mix(in srgb, ${bg} 94%, ${fg})`
    : `color-mix(in srgb, ${bg} 97%, ${fg})`;
  const layer2 = dark
    ? `color-mix(in srgb, ${bg} 91%, ${fg})`
    : `color-mix(in srgb, ${bg} 95%, ${fg})`;
  const layer3 = dark
    ? `color-mix(in srgb, ${bg} 88%, ${fg})`
    : `color-mix(in srgb, ${bg} 92%, ${fg})`;
  const elevated = dark
    ? `color-mix(in srgb, ${bg} 85%, ${fg})`
    : `color-mix(in srgb, ${bg} 72%, #ffffff)`;
  const codeBg = dark
    ? `color-mix(in srgb, ${bg} 92%, #000000)`
    : `color-mix(in srgb, ${bg} 96%, ${fg})`;
  const sidebarFill = dark
    ? `color-mix(in srgb, ${bg} 78%, #000000)`
    : `color-mix(in srgb, ${bg} 95%, ${fg})`;
  root.style.setProperty('--dsw-alias-bg-layer-1', layer1);
  root.style.setProperty('--dsw-alias-bg-layer-2', layer2);
  root.style.setProperty('--dsw-alias-bg-layer-3', layer3);
  root.style.setProperty('--dsw-alias-card-fill', layer1);
  root.style.setProperty('--dsw-alias-card-fill-hover', layer2);
  root.style.setProperty('--dsw-alias-settings-card-fill', layer2);
  root.style.setProperty('--dsh-panel-card-bg', layer1);
  root.style.setProperty('--dsh-panel-elevated-surface-bg', elevated);
  root.style.setProperty('--dsw-alias-bg-module-platform', layer2);
  root.style.setProperty('--dsw-alias-markdown-code-block', codeBg);
  root.style.setProperty('--dsh-codeblock-bg', codeBg);
  root.style.setProperty('--dsw-specific-sidebar-fill', sidebarFill);
  root.style.setProperty('--dsh-chrome-topbar-bg', sidebarFill);
  root.style.setProperty('--dsw-alias-button-primary-hover', `color-mix(in srgb, ${fg} 85%, ${bg})`);
  root.style.setProperty('--dsw-specific-input-major', `color-mix(in srgb, ${layer2} 85%, transparent)`);
  root.style.setProperty('--dsw-specific-menu', `color-mix(in srgb, ${elevated} 92%, transparent)`);
}

/**
 * Apply custom shell theme seed tokens onto `:root` for non-official windows.
 * @param {HTMLElement} root
 * @param {{ bg?: string, fg?: string, muted?: string, businessAccent?: string, accent?: string, line?: string }} theme
 * @param {boolean} dark
 */
function applySeedThemeTokens(root, theme, dark) {
  const businessAccent = theme.businessAccent || theme.accent;
  if (theme.bg) {
    root.style.setProperty('--dsw-alias-bg-base', theme.bg);
    root.style.setProperty('--dsw-alias-label-primary-foreground', theme.bg);
    root.style.setProperty('--dsw-alias-switch-thumb-checked', theme.bg);
  }
  if (theme.fg) {
    root.style.setProperty('--dsw-alias-label-primary', theme.fg);
    root.style.setProperty('--dsw-alias-brand-primary', theme.fg);
    root.style.setProperty('--dsw-alias-button-primary-fill', theme.fg);
    root.style.setProperty('--dsw-alias-switch-track-checked', theme.fg);
    root.style.setProperty('--dsw-alias-border-l1', `color-mix(in srgb, ${theme.fg} 6%, transparent)`);
    root.style.setProperty('--dsw-alias-border-l3', `color-mix(in srgb, ${theme.fg} 15%, transparent)`);
    root.style.setProperty('--dsw-alias-interactive-bg-hover', `color-mix(in srgb, ${theme.fg} 6%, transparent)`);
    root.style.setProperty('--dsw-alias-interactive-bg-active', `color-mix(in srgb, ${theme.fg} 10%, transparent)`);
  }
  if (theme.bg && theme.fg) {
    applyDerivedSurfaceTokens(root, theme.bg, theme.fg, dark);
  }
  if (theme.muted) {
    root.style.setProperty('--dsw-alias-label-tertiary', theme.muted);
    root.style.setProperty('--dsw-alias-label-secondary', theme.muted);
  }
  if (businessAccent) {
    root.style.setProperty('--dsw-alias-state-business-primary', businessAccent);
    root.style.setProperty('--dsw-alias-button-info-fill', businessAccent);
  }
  if (theme.line) {
    root.style.setProperty('--dsw-alias-border-l2', theme.line);
  }
}

function applyTheme(theme) {
  if (!theme) {
    return;
  }
  const dark = theme.scheme === 'dark';
  applyDarkAttribute(dark);
  const root = document.documentElement;
  root.style.colorScheme = theme.scheme || 'dark';
  // DeepSeek already ships both halves in dsh-webui-tokens.css.
  if (isBootTheme() || isOfficialShell() || theme.id === 'deepseek') {
    clearWallpaperOverrides(root);
    return;
  }
  applySeedThemeTokens(root, theme, dark);
  if (!isTransparentWindow()) {
    document.body?.style.setProperty('background', theme.bg || '');
  }
}

/**
 * @param {string | null | undefined} raw
 * @returns {boolean | null}
 */
function parseDarkHint(raw) {
  if (raw === '1' || raw === 'true' || raw === 'dark') {
    return true;
  }
  if (raw === '0' || raw === 'false' || raw === 'light') {
    return false;
  }
  return null;
}

function resolveInitialThemeHint() {
  try {
    if (typeof location !== 'undefined' && typeof URLSearchParams === 'function' && location.search) {
      const params = new URLSearchParams(location.search);
      const queryHint = parseDarkHint(params.get('dark') ?? params.get('scheme') ?? params.get('theme'));
      if (queryHint !== null) {
        return queryHint;
      }
    }
  } catch {
    // Ignore invalid search strings in synthetic or sandboxed environments.
  }
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const dataset = root?.dataset;
  if (dataset) {
    const dataHint = parseDarkHint(dataset.dark ?? dataset.themeScheme ?? dataset.scheme);
    if (dataHint !== null) {
      return dataHint;
    }
  }
  if (root?.hasAttribute?.('data-ds-dark-theme')) {
    return true;
  }
  return null;
}

function applyInitialThemeHint() {
  const dark = resolveInitialThemeHint();
  if (dark === null) {
    return;
  }
  applyTheme({ scheme: dark ? 'dark' : 'light' });
}

function watchTheme() {
  // Sync body attribute in case the initial hint ran in <head> before <body> existed.
  if (document.documentElement?.hasAttribute?.('data-ds-dark-theme')) {
    applyDarkAttribute(true);
  }
  const api = window.shell;
  if (api && typeof api.onTheme === 'function') {
    api.onTheme(applyTheme);
  }
  if (api && typeof api.getConfig === 'function') {
    Promise.resolve(api.getConfig())
      .then((config) => applyTheme(config?.themeTokens))
      .catch((error) => { console.warn('[src/renderer/theme.js] background operation failed', error); });
  }
}

applyInitialThemeHint();

window.applyShellTheme = applyTheme;
window.watchShellTheme = watchTheme;
