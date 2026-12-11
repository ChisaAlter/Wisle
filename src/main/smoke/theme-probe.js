'use strict';

const {
  SMOKE_TERMINAL,
  waitUntil,
  ensureDesktopOverflowMenu,
  setShellLayoutMode,
  titlebarButtonRect,
  clickTitlebarButton,
} = require('./titlebar-probe');

const READ_THEME_BACKGROUNDS_JS = `(() => {
  const stylesFor = (element) => {
    if (!element) return null;
    const styles = getComputedStyle(element);
    return {
      backgroundColor: styles.backgroundColor,
      backgroundImage: styles.backgroundImage,
      color: styles.color,
    };
  };
  const canvasPixel = (element) => {
    const canvas = element?.querySelector('canvas');
    if (!canvas || canvas.width < 1 || canvas.height < 1) return null;
    try {
      return Array.from(canvas.getContext('2d')?.getImageData(0, 0, 1, 1).data || []);
    } catch {
      return null;
    }
  };
  // Ghostty renders straight into a canvas inside [data-terminal-pane];
  // there is no xterm DOM to probe.
  const readOwner = (owner) => {
    const root = document.querySelector('[data-terminal-owner="' + owner + '"]');
    const pane = root?.querySelector('[data-terminal-pane]');
    return {
      root: stylesFor(root),
      pane: stylesFor(pane),
      canvasPixel: canvasPixel(pane),
    };
  };
  const tokenStyles = getComputedStyle(document.body);
  const rootTokenStyles = getComputedStyle(document.documentElement);
  const frame = document.querySelector('[class*="frame"]');
  const frameTokenStyles = frame ? getComputedStyle(frame) : null;
  const tokenValue = (name) => tokenStyles.getPropertyValue(name).trim()
    || rootTokenStyles.getPropertyValue(name).trim()
    || frameTokenStyles?.getPropertyValue(name).trim()
    || '';
  const tokens = {
    base: tokenValue('--dsw-alias-bg-base'),
    layer2: tokenValue('--dsw-alias-bg-layer-2'),
  };
  const isBlack = (value) => {
    const match = String(value || '').match(/rgba?\\(\\s*0[ ,]+0[ ,]+0(?:[ ,/]+(?:0|1(?:\\.0*)?))?\\s*\\)/i);
    return Boolean(match);
  };
  const owners = { surface: readOwner('surface'), drawer: readOwner('drawer') };
  const backgrounds = [
    owners.surface?.root?.backgroundColor,
    owners.surface?.pane?.backgroundColor,
    owners.drawer?.root?.backgroundColor,
    owners.drawer?.pane?.backgroundColor,
  ];
  return {
    ok: Boolean(
      owners.surface?.root
      && owners.surface?.pane
      && owners.drawer?.root
      && owners.drawer?.pane
      && tokens.base
      && tokens.layer2
      && backgrounds.every(value => !isBlack(value)),
    ),
    tokens,
    owners,
  };
})()`;

const TERMINAL_PANES_DEBUG_JS = `(() => {
  const read = (owner) => {
    const root = document.querySelector('[data-terminal-owner="' + owner + '"]');
    return {
      height: root?.getBoundingClientRect().height || 0,
      buttons: root ? Array.from(root.querySelectorAll('button')).map((el) => ({
        label: el.getAttribute('aria-label') || el.textContent || '',
        disabled: el.disabled,
      })) : [],
    };
  };
  return { ok: false, error: 'terminal panes did not open', debug: {
    surface: read('surface'),
    drawer: read('drawer'),
    cwd: document.querySelector('[data-terminal-owner="drawer"]')?.textContent || '',
  } };
})()`;

/**
 * Open both terminal owners and report the colors that actually reach the DOM and canvas.
 * @param {any} wc
 * @param {{ clickClientCenter: Function, pressEscape: Function, firstRunWorkspaceIsClear: Function }} helpers
 */
async function probeThemeBackgrounds(wc, helpers) {
  const { clickClientCenter, pressEscape, firstRunWorkspaceIsClear } = helpers;
  const wasAttached = wc.debugger.isAttached();
  let switchedForTerminal = false;
  if (!wasAttached) {
    await wc.debugger.attach('1.3');
  }
  try {
    await pressEscape(wc);
    await ensureDesktopOverflowMenu(wc, false);
    await waitUntil(() => wc.executeJavaScript(`(() => !document.querySelector('[role="menu"]'))()`), 3_000);
    if (!await firstRunWorkspaceIsClear(wc)) return { ok: false, error: 'onboarding still open' };
    await wc.executeJavaScript(`(() => {
      window.dispatchEvent(new CustomEvent('dshd-open-surface', { detail: { kind: 'terminal' } }));
      return true;
    })()`);
    const surface = await waitUntil(() => wc.executeJavaScript(`(() => {
      const root = document.querySelector('[data-terminal-owner="surface"]');
      return root && root.getBoundingClientRect().height > 0;
    })()`), 10_000);
    if (!surface) return { ok: false, error: 'surface terminal did not open' };

    const overflowReady = await ensureDesktopOverflowMenu(wc, true);
    if (!overflowReady) {
      const switched = await setShellLayoutMode(wc, 'classic');
      switchedForTerminal = switched.changed && switched.ok;
    }
    const terminalToggle = await waitUntil(() => titlebarButtonRect(wc, SMOKE_TERMINAL), 5_000);
    if (terminalToggle) {
      await clickClientCenter(wc, terminalToggle.x, terminalToggle.y);
    } else if (!await clickTitlebarButton(wc, SMOKE_TERMINAL)) {
      return { ok: false, error: 'terminal drawer toggle missing' };
    }
    const drawer = await waitUntil(() => wc.executeJavaScript(`(() => {
      const root = document.querySelector('[data-terminal-owner="drawer"]');
      return root && root.getBoundingClientRect().height > 0;
    })()`), 10_000);
    if (!drawer) return { ok: false, error: 'terminal drawer did not open' };

    await wc.executeJavaScript(`(() => {
      for (const owner of ['surface', 'drawer']) {
        const root = document.querySelector('[data-terminal-owner="' + owner + '"]');
        const button = root && Array.from(root.querySelectorAll('button')).find((el) =>
          /new terminal|\\u65b0\\u5efa\\u7ec8\\u7aef/i.test(el.getAttribute('aria-label') || el.textContent || ''));
        if (button && !button.disabled) button.click();
      }
      return true;
    })()`);
    const panesOpened = await waitUntil(() => wc.executeJavaScript(`(() => Boolean(
      document.querySelector('[data-terminal-owner="surface"] [data-terminal-pane]')
      && document.querySelector('[data-terminal-owner="drawer"] [data-terminal-pane]')
    ))()`), 15_000);
    if (!panesOpened) {
      return wc.executeJavaScript(TERMINAL_PANES_DEBUG_JS);
    }
    return wc.executeJavaScript(READ_THEME_BACKGROUNDS_JS);
  } finally {
    if (switchedForTerminal) {
      await setShellLayoutMode(wc, 'tabs').catch(() => { /* Best-effort restore after theme smoke. */ });
    }
    if (!wasAttached && wc.debugger.isAttached()) {
      try {
        wc.debugger.detach();
      } catch {
        // Detach is best-effort before process exit.
      }
    }
  }
}

module.exports = { probeThemeBackgrounds };
