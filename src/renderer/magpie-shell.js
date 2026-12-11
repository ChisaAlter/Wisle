'use strict';

(function () {
  /** @type {any} */
  const shell = /** @type {any} */ (window).shell;
  if (!shell) return;

  if (shell.platform) {
    document.documentElement.dataset.platform = shell.platform;
  }

  const OWNERSHIP_KEYS = {
    external: 'magpie.ownership.external',
    'external-ui-companion': 'magpie.ownership.external',
    'managed-shared-config': 'magpie.ownership.managedShared',
    managed: 'magpie.ownership.managed',
  };

  /** @param {string} key */
  function magpieT(key) {
    const i18n = (/** @type {any} */ (window)).shellI18n;
    return i18n && typeof i18n.t === 'function' ? i18n.t(key) : key;
  }

  /** @type {any} */
  let lastMeta = null;

  /** @param {any} meta */
  function renderMeta(meta) {
    if (!meta || typeof meta !== 'object') return;
    lastMeta = meta;
    const dark = meta.theme?.scheme === 'dark';
    document.documentElement.toggleAttribute('data-ds-dark-theme', dark);
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';

    const ownership = document.getElementById('magpie-ownership');
    const key = OWNERSHIP_KEYS[/** @type {keyof typeof OWNERSHIP_KEYS} */ (meta.ownership)];
    const label = key ? magpieT(key) : '';
    if (ownership) {
      ownership.textContent = label;
      ownership.hidden = !label;
    }
    const ver = document.getElementById('magpie-version');
    if (ver) {
      ver.textContent = meta.version ? `v${meta.version}` : '';
      ver.hidden = !meta.version;
    }
  }

  document.getElementById('magpie-reload-btn')?.addEventListener('click', () => {
    shell.reloadPage?.();
  });

  if (typeof shell.onMeta === 'function') {
    shell.onMeta(renderMeta);
  }
  if (typeof shell.getMeta === 'function') {
    Promise.resolve(shell.getMeta()).then(renderMeta).catch(() => {
      // Meta updates continue arriving via onMeta if the initial pull races close.
    });
  }
  if ((/** @type {any} */ (window)).shellI18n) {
    (/** @type {any} */ (window)).shellI18n.watchLocale(shell);
    (/** @type {any} */ (window)).shellI18n.subscribe(() => {
      if (lastMeta) renderMeta(lastMeta);
    });
  }
})();
