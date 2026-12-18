const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const inject = read('main/harness-chrome-inject.js');
const boot = read('renderer/boot.css');
const launcher = read('renderer/launcher.css');
const scrim = read('renderer/update-dialog.css');
const themeTokens = read('../vendor/deepseek-harness/packages/client/ui-theme/src/styles/base.css');
const skinTokens = read('../vendor/deepseek-harness/packages/client/ui-theme/src/styles/skins.css');
const frameRadius = themeTokens.match(/--dsw-radius-xl:\s*([^;]+);/)?.[1];
assert.equal(frameRadius, '20px');
const resolveFrameRadius = (css) => css.replaceAll('var(--dsw-radius-xl)', frameRadius);
const frameModule = resolveFrameRadius(read('../vendor/deepseek-harness/packages/client/ui-layout/src/client/AppFrame.module.css'));
const tabBarModule = read('../vendor/deepseek-harness/packages/client/ui-workspace/src/client/SessionTabBar.module.css');
const chrome = read('main/chrome.js');
const updateOverlay = read('main/update-overlay.js');
const live2d = read('main/desktop-live2d.js');

// The transparent windows draw their own rounded silhouette; every layer that
// paints the outer edge must share the one radius (design-language 外框圆角 20)
// or the windows drift apart again. Maximized windows drop the radius to 0.
// The layers inside the harness page also pin corner-shape: round — the
// client-wide superellipse(1.5) would otherwise pull the shell corner tight.
test('the injected chrome exposes one shared silhouette radius', () => {
  assert.match(inject, /const FRAME_RADIUS = 20;/);
  const rules = {
    body: /(?:^|[,{\n]\s*)body\s*\{([\s\S]*?position:\s*relative[\s\S]*?)\n\s*\}/,
    canvas: /#\$\{FRAME_CANVAS_ID\}\s*\{([\s\S]*?)\n\s*\}/,
    wallpaper: /#dsh-wallpaper\s*\{([\s\S]*?)\n\s*\}/,
    ring: /#\$\{FRAME_RING_ID\}\s*\{([\s\S]*?)\n\s*\}/,
  };
  for (const [layer, re] of Object.entries(rules)) {
    const block = inject.match(re);
    assert.ok(block, `${layer} rule`);
    assert.match(block[1], /border-radius:\s*\$\{FRAME_RADIUS\}px/, `${layer} radius`);
    assert.match(block[1], /corner-shape:\s*round/, `${layer} corner-shape`);
  }
});

test('boot page silhouette layers use the shared radius and zero out maximized', () => {
  assert.match(boot, /body\s*\{[^}]*border-radius:\s*20px/);
  assert.match(boot, /\.scene\s*\{[^}]*border-radius:\s*20px/);
  assert.match(boot, /html\[data-window-maximized\][^}]*\.scene[^}]*border-radius:\s*0/);
});

test('launcher shell uses the shared radius, the l2 edge ring, and zeroes out maximized', () => {
  const shell = launcher.match(/\.shell\s*\{([^}]*)\}/)?.[1];
  const ring = launcher.match(/\.shell::after\s*\{([^}]*)\}/)?.[1];
  assert.ok(shell, 'shell rule');
  assert.ok(ring, 'shell edge ring rule');
  assert.match(shell, /border-radius:\s*20px/);
  // Keep a single edge ring on the overlay so child backgrounds cannot cover
  // it; a second inset shadow on the shell would darken the rounded edge.
  assert.doesNotMatch(shell, /box-shadow:/);
  assert.match(ring, /border:\s*var\(--dsh-window-hairline, 1px\) solid var\(--dsw-alias-border-l2\)/);
  assert.match(ring, /border-radius:\s*inherit/);
  assert.match(ring, /pointer-events:\s*none/);
  assert.match(launcher, /html\[data-window-maximized\]\s*\.shell[\s\S]*?border-radius:\s*0/);
  assert.match(launcher, /html\[data-window-maximized\]\s*\.shell::after[\s\S]*?border:\s*0/);
  assert.match(launcher, /html\[data-platform="win32"\]\s*\.shell[\s\S]*?border-radius:\s*0/);
});

// Transparent non-shell overlays (pet/live2d) opt out of the OS corner mask,
// while Windows shell windows use opaque native DWM rounding (roundedCorners: true).
test('transparent silhouette windows opt out of the OS corner mask while Windows shells use native DWM corners', () => {
  assert.match(chrome, /roundedCorners:\s*!overrides\.transparent/);
  assert.match(chrome, /roundedCorners:\s*true/);
  assert.match(updateOverlay, /roundedCorners:\s*process\.platform === 'win32'/);
  assert.match(live2d, /roundedCorners:\s*false/);
});

test('dialog scrim and AppFrame carry the shared radius into their own planes and clear it on native Windows frames', () => {
  assert.match(scrim, /body::before\s*\{[^}]*border-radius:\s*20px/);
  assert.match(frameModule, /border-radius:\s*20px/);
  assert.match(frameModule, /corner-shape:\s*round/);
  assert.match(frameModule, /:global\(html\[data-native-window-frame\]\)\s*\.frame\s*\{\s*border-radius:\s*0;/);
  assert.match(frameModule, /--dsh-windows-content-radius:\s*20px/);
});

test('native Windows frames bypass CSS 20px clipping while transparent windows retain native motion', () => {
  assert.match(inject, /html\[data-native-window-frame\]/);
  assert.match(chrome, /if\s*\(transparentWindows\.has\(win\)\)\s*\{\s*enableNativeWindowMotion\(win\);/);
});

test('desktopTabs uses a 40px topbar, 6px tabs and platform-specific workspace corners', () => {
  assert.match(themeTokens, /--dsh-desktop-topbar-height:\s*40px;/);
  assert.match(themeTokens, /--dsh-window-corner-radius:\s*20px;/);
  assert.match(themeTokens, /--dsh-workspace-inset:\s*6px;/);
  assert.match(themeTokens, /--dsh-workspace-radius:\s*14px;/);
  assert.match(themeTokens, /--dsw-radius-compact:\s*6px;/);
  assert.match(themeTokens, /--dsh-tab-radius:\s*var\(--dsw-radius-compact\);/);
  assert.match(themeTokens, /html\[data-platform='win32'\],\s*html\[data-native-window-frame\]\s*\{[^}]*--dsh-window-corner-radius:\s*8px;[^}]*--dsh-workspace-inset:\s*4px;[^}]*--dsh-workspace-radius:\s*8px;/s);
  assert.match(themeTokens, /html\[data-window-maximized\],\s*html\[data-fullscreen\]\s*\{[^}]*--dsh-window-corner-radius:\s*0px;[^}]*--dsh-workspace-radius:\s*8px;/s);
  assert.match(themeTokens, /html\[data-platform='win32'\]\[data-window-maximized\][\s\S]*?html\[data-native-window-frame\]\[data-fullscreen\]\s*\{[^}]*--dsh-workspace-radius:\s*8px;/s);
  assert.doesNotMatch(skinTokens, /--dsh-(?:workspace-(?:radius|inset)|tab-radius)\s*:/);

  assert.match(frameModule, /\.desktopTopbar\s*\{[^}]*height:\s*var\(--dsh-desktop-topbar-height,\s*40px\);/s);
  assert.match(frameModule, /\.captionDrag\s*\{[^}]*height:\s*var\(--dsh-desktop-topbar-height,\s*40px\);/s);
  assert.match(frameModule, /\.workspaceSurface\s*\{[^}]*border-radius:\s*var\(--dsh-workspace-radius,[^;]+\);\s*corner-shape:\s*round;/s);

  const tabRule = tabBarModule.match(/^\.tab\s*\{([^}]*)\}/m)?.[1];
  assert.ok(tabRule, '.tab rule');
  assert.match(tabRule, /border-radius:\s*var\(--dsh-tab-radius(?:\s*,[^;]+)?\);/);
  assert.match(tabRule, /corner-shape:\s*round;/);
});
