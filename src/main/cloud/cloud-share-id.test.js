'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const {
  MACHINE_ID_FILENAME,
  MACHINE_ID_RE,
  isValidMachineId,
  generateMachineId,
  loadOrCreateMachineId,
  encodePeerId,
  parsePeerId,
  encodePeerWorkspaceFileScopeId,
  parsePeerWorkspaceFileScopeId,
  isLivePeerSelfEcho,
} = require('./cloud-share-id');

test('generateMachineId and loadOrCreateMachineId persist stable mch_<32-hex> atomically with 0600 permissions', async () => {
  const generated = generateMachineId();
  assert.match(generated, MACHINE_ID_RE);
  assert.equal(isValidMachineId(generated), true);
  assert.equal(isValidMachineId('dev_0123456789abcdef0123456789abcdef'), false);
  assert.equal(isValidMachineId('mch_0123456789ABCDEF0123456789ABCDEF'), false);
  assert.equal(isValidMachineId('mch_short'), false);
  assert.equal(isValidMachineId('mch_0123456789abcdef0123456789abcdef~extra'), false);

  await withOwnedTempDir('wisle-machine-id-', async (dir) => {
    const first = loadOrCreateMachineId(dir, { now: () => 1_797_700_000_000 });
    assert.match(first, /^mch_[0-9a-f]{32}$/);
    const filePath = path.join(dir, MACHINE_ID_FILENAME);
    assert.equal(fs.existsSync(filePath), true);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(filePath).mode & 0o777;
      assert.equal(mode, 0o600, 'machineId file must be persisted with 0600 permissions');
    }

    // Second call returns the exact same stable machineId.
    const second = loadOrCreateMachineId(dir);
    assert.equal(second, first);

    // Corrupt JSON recovers by regenerating a valid mch_<32-hex>.
    fs.writeFileSync(filePath, '{not-valid-json', 'utf8');
    const recovered = loadOrCreateMachineId(dir);
    assert.match(recovered, MACHINE_ID_RE);
    assert.equal(loadOrCreateMachineId(dir), recovered);

    // Symlink target is refused fail-closed.
    if (process.platform !== 'win32') {
      const decoy = path.join(dir, 'decoy.json');
      fs.writeFileSync(decoy, JSON.stringify({ version: 1, machineId: first }), 'utf8');
      fs.rmSync(filePath);
      fs.symlinkSync(decoy, filePath);
      assert.throws(
        () => loadOrCreateMachineId(dir),
        (/** @type {any} */ err) => err?.code === 'UNSAFE_FILE_TYPE',
      );
    }
  });
});

test('encodePeerId and parsePeerId split strictly on first two ~ delimiters and preserve arbitrary ~ in localRawId', () => {
  const mch = 'mch_0123456789abcdef0123456789abcdef';

  const simple = encodePeerId(mch, 'ses_42');
  assert.equal(simple, `peer~${mch}~ses_42`);
  assert.deepEqual(parsePeerId(simple), { machineId: mch, localRawId: 'ses_42' });

  // Lossless round-trip with arbitrary `~`, `:`, `/`, and `ws~` inside localRawId!
  const trickyIds = [
    'bot~alpha~beta~~gamma',
    '~leading-tilde',
    'trailing-tilde~',
    'ws~session-starting-with-ws-tilde',
    'group:foo/bar~baz~1',
  ];
  for (const rawId of trickyIds) {
    const encoded = encodePeerId(mch, rawId);
    assert.deepEqual(parsePeerId(encoded), { machineId: mch, localRawId: rawId }, `lossless roundtrip for ${rawId}`);
  }

  // Invalid inputs return null from parsePeerId and throw VALIDATION_ERROR from encodePeerId.
  for (const invalid of [
    null,
    undefined,
    '',
    'ses_local',
    `peer~${mch}`,
    `peer~${mch}~`,
    `peer~${mch}~   `,
    'peer~mch_INVALIDUPPERCASE0123456789ABCDEF~ses_1',
    'peer~dev_0123456789abcdef0123456789abcdef~ses_1',
    `peer~${mch}~bad\nnewline`,
    `other~${mch}~ses_1`,
  ]) {
    assert.equal(parsePeerId(invalid), null, `must reject ${String(invalid)}`);
  }

  assert.throws(
    () => encodePeerId('dev_0123456789abcdef0123456789abcdef', 'ses_1'),
    (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
  );
  assert.throws(
    () => encodePeerId(mch, ''),
    (/** @type {any} */ err) => err?.code === 'VALIDATION_ERROR',
  );
});

test('encodePeerWorkspaceFileScopeId and parsePeerWorkspaceFileScopeId strictly scope workspaceFileScopeId without conflating sessionIds', () => {
  const mch = 'mch_fedcba9876543210fedcba9876543210';

  const scope = encodePeerWorkspaceFileScopeId(mch, 'ws_proj_1');
  assert.equal(scope, `peer~${mch}~ws~ws_proj_1`);
  assert.deepEqual(parsePeerWorkspaceFileScopeId(scope), { machineId: mch, localWorkspaceId: 'ws_proj_1' });

  const tildeWs = encodePeerWorkspaceFileScopeId(mch, 'ws~with~tildes~end');
  assert.deepEqual(parsePeerWorkspaceFileScopeId(tildeWs), { machineId: mch, localWorkspaceId: 'ws~with~tildes~end' });

  // Non-workspace peer IDs or empty workspace IDs are rejected by parsePeerWorkspaceFileScopeId.
  assert.equal(parsePeerWorkspaceFileScopeId(`peer~${mch}~ses_123`), null);
  assert.equal(parsePeerWorkspaceFileScopeId(`peer~${mch}~ws~`), null);
  assert.equal(parsePeerWorkspaceFileScopeId(`peer~${mch}~ws~   `), null);
  assert.equal(parsePeerWorkspaceFileScopeId('ws~local_1'), null);

  // Ordinary parsePeerId does NOT strip `ws~` so session IDs starting with `ws~` stay lossless.
  assert.deepEqual(parsePeerId(`peer~${mch}~ws~actually_a_session`), {
    machineId: mch,
    localRawId: 'ws~actually_a_session',
  });
});

test('isLivePeerSelfEcho returns true ONLY when shareSource === live-peer and originMachineId === selfMachineId', () => {
  const selfId = 'mch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const otherId = 'mch_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  assert.equal(isLivePeerSelfEcho({ shareSource: 'live-peer', originMachineId: selfId }, selfId), true);
  // Migrated cloud-sandbox assets carrying same originMachineId MUST NOT be suppressed!
  assert.equal(isLivePeerSelfEcho({ shareSource: 'cloud-sandbox', originMachineId: selfId }, selfId), false);
  // Bare originMachineId without shareSource === 'live-peer' MUST NOT be suppressed!
  assert.equal(isLivePeerSelfEcho({ originMachineId: selfId }, selfId), false);
  // Other machines' live-peer items MUST NOT be suppressed!
  assert.equal(isLivePeerSelfEcho({ shareSource: 'live-peer', originMachineId: otherId }, selfId), false);
  // Invalid selfMachineId or non-object item MUST return false.
  assert.equal(isLivePeerSelfEcho({ shareSource: 'live-peer', originMachineId: selfId }, ''), false);
  assert.equal(isLivePeerSelfEcho(null, selfId), false);
  assert.equal(isLivePeerSelfEcho(undefined, selfId), false);
});
