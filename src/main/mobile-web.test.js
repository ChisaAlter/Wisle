const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  resolveMobileWebRoot,
  resolveSpaAsset,
} = require('./mobile-web');

test('resolveSpaAsset blocks traversal and missing test files', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-spa-')));
  fs.writeFileSync(path.join(root, 'index.html'), '<html>手机远程</html>');
  fs.writeFileSync(path.join(root, 'app.js'), 'window.DSH_MOBILE = true;');
  try {
    assert.equal(resolveSpaAsset(root, '/').file, path.join(root, 'index.html'));
    assert.equal(resolveSpaAsset(root, '/app.js').type, 'text/javascript; charset=utf-8');
    assert.equal(resolveSpaAsset(root, '/../package.json'), null);
    assert.equal(resolveSpaAsset(root, '/missing.js'), null);
    assert.equal(resolveSpaAsset(root, '/chat').file, path.join(root, 'index.html'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveMobileWebRoot points at mobile/web', () => {
  const root = resolveMobileWebRoot();
  assert.match(root.replace(/\\/g, '/'), /mobile\/web$/);
});

test('packaged mobile pages share only the public viewer, its bundles and the whale image', (t) => {
  const app = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mobile-package-')));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  const main = path.join(app, 'src/main');
  const viewer = path.join(app, 'src/renderer/whale-ui');
  const mobile = path.join(app, 'mobile/web');
  for (const dir of [main, path.join(viewer, 'assets'), path.join(app, 'assets'), mobile]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const name of ['mobile-web.js', 'whale-ui.js']) {
    fs.copyFileSync(path.join(__dirname, name), path.join(main, name));
  }
  const spa = require(path.join(main, 'mobile-web.js'));
  assert.equal(spa.resolveMobileWebRoot(), mobile);
  for (const [pathname, file, type] of [
    ['/assets/whale-head.png', path.join(app, 'assets/whale-head.png'), 'image/png'],
    ['/whale-ui/viewer.html', path.join(viewer, 'viewer.html'), 'text/html; charset=utf-8'],
    ['/whale-ui/assets/three.js', path.join(viewer, 'assets/three.js'), 'text/javascript; charset=utf-8'],
  ]) {
    fs.writeFileSync(file, 'public');
    assert.deepEqual(spa.resolveSpaAsset(mobile, pathname + '?v=1'), { file, type });
    assert.equal(spa.resolveSpaAsset(path.join(app, 'unrelated'), pathname), null);
  }
  for (const name of ['host.cjs', 'build.json', 'assets/private.js']) {
    fs.writeFileSync(path.join(viewer, name), 'private');
    assert.equal(spa.resolveSpaAsset(mobile, '/whale-ui/' + name), null);
  }
  fs.writeFileSync(path.join(app, 'assets/icon.png'), 'private');
  assert.equal(spa.resolveSpaAsset(mobile, '/assets/icon.png'), null);
  assert.equal(spa.resolveSpaAsset(mobile, '/whale-ui/assets/%2e%2e%2fhost.cjs'), null);
  assert.equal(spa.resolveSpaAsset(mobile, '/whale-ui/assets/mermaid.js'), null);
  const local = path.join(mobile, 'whale-ui/viewer.html');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, 'mobile deployment');
  assert.equal(spa.resolveSpaAsset(mobile, '/whale-ui/viewer.html').file, local);
});

test('SPA paths decode exactly once, including literal percent filenames', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-spa-')));
  try {
    for (const name of ['报告.js', 'my app.js', 'a%20b.js', 'a%name.js']) {
      fs.writeFileSync(path.join(root, name), 'asset');
      assert.equal(resolveSpaAsset(root, `/${encodeURIComponent(name)}`).file, path.join(root, name));
    }
    assert.equal(resolveSpaAsset(root, '/%252e%252e%252fpackage.json'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mobile app boots offer v2 through DaemonClient instead of retired HTTP login', () => {
  const root = resolveMobileWebRoot();
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const connect = fs.readFileSync(path.join(root, 'app/connect.js'), 'utf8');
  assert.match(app, /import \{ connect, connectCloud, connectSaved \} from '\.\/app\/connect\.js\?[^']+'/);
  assert.match(connect, /pairFromOfferUrl\(api, offerUrl, \{ signal \}\)/);
  assert.match(app, /connect\(window\.location\.href\)/);
  assert.doesNotMatch(app + connect, /loginWithOffer/);
  assert.doesNotMatch(app + connect, /offerFromHash/);
});
