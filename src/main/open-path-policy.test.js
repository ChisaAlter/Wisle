'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  SAFE_OPEN_FILE_EXTENSIONS,
  BLOCKED_DIRECTORY_BUNDLE_EXTENSIONS,
  isSafeOpenFilePath,
  isBlockedDirectoryBundlePath,
  hasMacOsBundleMetadata,
  evaluateOpenPathPolicy,
} = require('./open-path-policy');

test('isSafeOpenFilePath allows only explicit safe document/media extensions and rejects evasions', () => {
  for (const ext of ['.txt', '.md', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.csv', '.json', '.log', '.mp4', '.mp3', '.wav', '.docx', '.xlsx', '.pptx']) {
    assert.equal(SAFE_OPEN_FILE_EXTENSIONS.has(ext), true, `allowlist must contain ${ext}`);
    assert.equal(isSafeOpenFilePath(`/workspace/sample${ext}`), true, `must allow ${ext}`);
    assert.equal(isSafeOpenFilePath(`/workspace/SAMPLE${ext.toUpperCase()}`), true, `must allow uppercase ${ext}`);
  }

  const disallowed = [
    '/workspace/inert.tool',
    '/workspace/inert.jar',
    '/workspace/inert.chm',
    '/workspace/inert.msc',
    '/workspace/inert.msix',
    '/workspace/inert.webloc',
    '/workspace/inert.sh',
    '/workspace/INERT.SH',
    '/workspace/Inert.Tool',
    '/workspace/script.js',
    '/workspace/macro.docm',
    '/workspace/macro.xlsm',
    '/workspace/Makefile',
    '/workspace/.txt',
    '/workspace/notes.txt.',
    '/workspace/notes.txt ',
    'C:\\workspace\\notes.txt.',
    'C:\\workspace\\notes.txt ',
    '/workspace/notes.txt/',
    '',
    null,
  ];
  for (const target of disallowed) {
    assert.equal(isSafeOpenFilePath(target), false, `must reject ${JSON.stringify(target)}`);
  }
});

test('isBlockedDirectoryBundlePath catches all macOS bundle extensions, case variants, and trailing slashes/dots/spaces', () => {
  const expectedBundles = [
    '.app', '.action', '.workflow', '.scptd', '.osax', '.pkg', '.mpkg',
    '.bundle', '.prefpane', '.saver', '.plugin', '.framework', '.kext', '.xpc', '.appex',
  ];
  for (const ext of expectedBundles) {
    assert.equal(BLOCKED_DIRECTORY_BUNDLE_EXTENSIONS.has(ext), true, `bundle set must contain ${ext}`);
    assert.equal(isBlockedDirectoryBundlePath(`/workspace/Demo${ext}`), true, `must block ${ext}`);
    assert.equal(isBlockedDirectoryBundlePath(`/workspace/Demo${ext.toUpperCase()}/`), true, `must block uppercase trailing slash ${ext}`);
    assert.equal(isBlockedDirectoryBundlePath(`C:\\workspace\\Demo${ext}\\`), true, `must block Windows trailing backslash ${ext}`);
    assert.equal(isBlockedDirectoryBundlePath(`/workspace/Demo${ext}. `), true, `must block trailing dot/space ${ext}`);
  }

  for (const okDir of ['/workspace', '/workspace/NormalDir', '/workspace/node.js', '/workspace/v1.2.3', '.']) {
    assert.equal(isBlockedDirectoryBundlePath(okDir), false, `must allow normal dir ${okDir}`);
  }
});

test('evaluateOpenPathPolicy enforces symlink defense on both paths and detects Contents/Info.plist bundles', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-open-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const normalDir = path.join(dir, 'NormalDir');
  const disguisedBundle = path.join(dir, 'DisguisedDir');
  fs.mkdirSync(normalDir);
  fs.mkdirSync(path.join(disguisedBundle, 'Contents'), { recursive: true });
  fs.writeFileSync(path.join(disguisedBundle, 'Contents', 'Info.plist'), '<plist/>');

  assert.equal(hasMacOsBundleMetadata(normalDir), false);
  assert.equal(hasMacOsBundleMetadata(disguisedBundle), true);

  assert.deepEqual(
    evaluateOpenPathPolicy({ requestedPath: normalDir, resolvedPath: normalDir, isDirectory: true }),
    { allowed: true },
  );

  const plistResult = evaluateOpenPathPolicy({
    requestedPath: disguisedBundle,
    resolvedPath: disguisedBundle,
    isDirectory: true,
  });
  assert.equal(plistResult.allowed, false);

  // Symlink from safe name to .scptd bundle and from .app name to normal dir are both rejected
  assert.equal(
    evaluateOpenPathPolicy({
      requestedPath: path.join(dir, 'innocent-link'),
      resolvedPath: path.join(dir, 'Inert.scptd'),
      isDirectory: true,
    }).allowed,
    false,
  );
  assert.equal(
    evaluateOpenPathPolicy({
      requestedPath: path.join(dir, 'Disguised.app'),
      resolvedPath: normalDir,
      isDirectory: true,
    }).allowed,
    false,
  );

  // Regular files must have allowlisted extensions on both requestedPath and resolvedPath
  assert.equal(
    evaluateOpenPathPolicy({
      requestedPath: path.join(dir, 'notes.md'),
      resolvedPath: path.join(dir, 'target.txt'),
      isDirectory: false,
    }).allowed,
    true,
  );
  assert.equal(
    evaluateOpenPathPolicy({
      requestedPath: path.join(dir, 'notes.md'),
      resolvedPath: path.join(dir, 'payload.sh'),
      isDirectory: false,
    }).allowed,
    false,
  );
  assert.equal(
    evaluateOpenPathPolicy({
      requestedPath: path.join(dir, 'payload.tool'),
      resolvedPath: path.join(dir, 'notes.md'),
      isDirectory: false,
    }).allowed,
    false,
  );
});
