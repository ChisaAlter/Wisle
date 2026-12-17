'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const {
  DEFAULT_BUNDLE_WORKER_RESOURCE_LIMITS,
  computeBundleSha256,
  createPortableBundleWorker,
  decodeSessionLogBytes,
  encodeSegment,
  encodeSessionLogZstd,
  packLocalSessionToBundle,
  packLocalSessionToBundleAsync,
  projectKey,
  restoreBundleToLocalSession,
  restoreBundleToLocalSessionAsync,
  sha256Hex,
} = require('./portable-bundle');
const { decodeStrictBase64 } = require('./portable-bundle-jsonl');

test('portable-bundle packs local .jsonl.zstd session with verified attachments and restores an independent local session without copying SQLite', async () => {
  await withOwnedTempDir('wisle-bundle-test-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const sourceCwd = path.join(tmpDir, 'repo');
    const sessionsRoot = path.join(dshHome, 'sessions');
    const sourceSessionId = 'local_ses_1';
    const sessionDir = path.join(sessionsRoot, projectKey(sourceCwd), encodeSegment(sourceSessionId));
    fs.mkdirSync(sessionDir, { recursive: true });

    // Place a decoy SQLite DB that must never be copied or packed.
    fs.writeFileSync(path.join(dshHome, 'sessions.sqlite'), 'SQLITE-DECOY-DO-NOT-COPY');

    const imgBytes = Buffer.from('fake-png-binary-payload');
    const imgSha = sha256Hex(imgBytes);
    const objDir = path.join(dshHome, 'attachments', 'v1', 'objects', imgSha.slice(0, 2));
    fs.mkdirSync(objDir, { recursive: true });
    fs.writeFileSync(path.join(objDir, imgSha), imgBytes);

    const headerLine = JSON.stringify({
      type: 'session',
      version: 4,
      id: sourceSessionId,
      createdAt: 1700000000000,
      cwd: sourceCwd,
      isSeeded: false,
      delegationDepth: 0,
    });
    const eventsText = [
      JSON.stringify({
        type: 'session/title',
        seq: 0,
        time: 1700000001000,
        data: { title: 'Test Portable Migration' },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1700000002000,
        surfaceOp: { kind: 'append' },
        data: {
          text: 'Inspect image',
          apiKey: 'should-be-redacted',
          attachments: [{ attachmentId: `sha256:${imgSha}`, kind: 'image', mediaType: 'image/png', originalName: 'screen.png' }],
        },
      }),
    ].join('\n') + '\n';

    fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), encodeSessionLogZstd(headerLine, eventsText));

    const packed = packLocalSessionToBundle({
      dshHome,
      sessionId: sourceSessionId,
      spaceId: 'spc_1',
      now: () => 1700000010000,
    });

    assert.equal(packed.bundleVersion, '1.0');
    assert.equal(packed.bundleSha256, computeBundleSha256(packed.manifest));
    assert.equal(packed.manifest.title, 'Test Portable Migration');
    assert.equal(packed.manifest.eventsDigest.eventCount, 2);
    assert.equal(packed.manifest.attachments.length, 1);
    assert.equal(packed.manifest.attachments[0].sha256, imgSha);
    assert.equal(Buffer.from(packed.blobs[imgSha], 'base64').toString('utf8'), 'fake-png-binary-payload');

    const rawEvents = zlib.gunzipSync(Buffer.from(packed.eventsGzipBase64, 'base64')).toString('utf8');
    assert.equal(rawEvents.includes('should-be-redacted'), false);
    assert.equal(rawEvents.includes('SQLITE-DECOY'), false);

    // Import into a clean second dsh-home as an independent local session.
    const targetHome = path.join(tmpDir, 'target-dsh-home');
    const restored = restoreBundleToLocalSession(packed, {
      dshHome: targetHome,
      now: () => 1700000020000,
    });

    assert.equal(restored.ok, true);
    assert.notEqual(restored.localSessionId, sourceSessionId);
    assert.equal(restored.eventCount, 2);
    assert.equal(restored.attachmentCount, 1);
    assert.ok(fs.existsSync(restored.sessionPath));
    assert.equal(fs.existsSync(path.join(targetHome, 'sessions.sqlite')), false);

    const restoredObjPath = path.join(targetHome, 'attachments', 'v1', 'objects', imgSha.slice(0, 2), imgSha);
    assert.deepEqual(fs.readFileSync(restoredObjPath), imgBytes);

    const decodedRestored = decodeSessionLogBytes(fs.readFileSync(restored.sessionPath), true)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(decodedRestored[0].type, 'session');
    assert.equal(decodedRestored[0].id, restored.localSessionId);
    assert.equal(decodedRestored[0].version, 4);
    assert.equal(decodedRestored[1].type, 'session/title');
    assert.equal(decodedRestored[2].type, 'user/message');
  });
});

test('portable-bundle strictly rejects tampered SHA-256 and path-traversal payloads on import', async () => {
  await withOwnedTempDir('wisle-bundle-sec-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const sessionDir = path.join(dshHome, 'sessions', '_no-cwd', encodeSegment('ses_sec'));
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'session.v4.jsonl'),
      `${JSON.stringify({ type: 'session', version: 4, id: 'ses_sec', createdAt: 1, isSeeded: false, delegationDepth: 0 })}\n`
      + `${JSON.stringify({ type: 'turn/start', seq: 0, time: 2, data: {} })}\n`,
    );

    const packed = packLocalSessionToBundle({ dshHome, sessionId: 'ses_sec', spaceId: 'spc_sec' });

    const tamperedManifest = {
      ...packed,
      manifest: { ...packed.manifest, title: 'Evil Override' },
    };
    assert.throws(
      () => restoreBundleToLocalSession(tamperedManifest, { dshHome }),
      { code: 'BUNDLE_INTEGRITY_ERROR' },
    );

    const badSubdirManifest = {
      ...packed.manifest,
      workspaceRef: { mode: 'logical-folder', logicalRepoKey: 'k', relativeSubdir: '../../etc' },
    };
    const badTraversalBundle = {
      ...packed,
      manifest: badSubdirManifest,
      bundleSha256: computeBundleSha256(badSubdirManifest),
    };
    assert.throws(
      () => restoreBundleToLocalSession(badTraversalBundle, { dshHome }),
      { code: 'BUNDLE_PATH_TRAVERSAL' },
    );

    const fakeSha = crypto.createHash('sha256').update('real').digest('hex');
    const badBlobManifest = {
      ...packed.manifest,
      attachments: [{ attachmentId: 'att_1', sha256: fakeSha, kind: 'image', mediaType: 'image/png', bytes: 4 }],
    };
    assert.throws(
      () => restoreBundleToLocalSession({
        ...packed,
        manifest: badBlobManifest,
        bundleSha256: computeBundleSha256(badBlobManifest),
        blobs: { [fakeSha]: Buffer.from('evil').toString('base64') },
      }, { dshHome }),
      { code: 'BUNDLE_INTEGRITY_ERROR' },
    );
  });
});

test('portable-bundle v2 preserves seeded inheritedEventCount, remaps parentSession/subagentCatalog, stays byte-compatible with Wisle-Cloud ManifestSchema, redacts secrets, and prevents orphan attachments on collision', async () => {
  await withOwnedTempDir('wisle-bundle-v2-lineage-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const sourceCwd = path.join(tmpDir, 'repo');
    const sessionDir = path.join(dshHome, 'sessions', projectKey(sourceCwd), encodeSegment('child_src_1'));
    fs.mkdirSync(sessionDir, { recursive: true });

    const imgBytes = Buffer.from('lineage-attachment-bytes');
    const imgSha = sha256Hex(imgBytes);
    const objDir = path.join(dshHome, 'attachments', 'v1', 'objects', imgSha.slice(0, 2));
    fs.mkdirSync(objDir, { recursive: true });
    fs.writeFileSync(path.join(objDir, imgSha), imgBytes);

    const headerLine = JSON.stringify({
      type: 'session',
      version: 4,
      id: 'child_src_1',
      parentSession: 'parent_old_1',
      createdAt: 1700000000000,
      cwd: sourceCwd,
      isSeeded: true,
      delegationDepth: 2,
    });
    const eventsText = [
      JSON.stringify({ type: 'user/message', seq: 0, time: 1, data: { text: 'inherited msg with ghp_1234567890abcdef1234567890abcdef1234' } }),
      JSON.stringify({ type: 'assistant/message', seq: 1, time: 2, data: { text: 'inherited reply' } }),
      JSON.stringify({ type: 'session/end-seed', seq: 2, time: 3, data: { inherited: true } }),
      JSON.stringify({
        type: 'subagent/catalog',
        seq: 3,
        time: 4,
        data: { entries: [{ id: 'sub_old_1', parentSessionId: 'child_src_1', role: 'verifier' }] },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 4,
        time: 5,
        data: {
          text: 'live prompt with sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz',
          attachments: [{ attachmentId: `sha256:${imgSha}`, kind: 'image', mediaType: 'image/png' }],
        },
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), encodeSessionLogZstd(headerLine, eventsText));

    const packed = packLocalSessionToBundle({
      dshHome,
      sessionId: 'child_src_1',
      spaceId: 'spc_lineage',
    });

    // Real inheritedEventCount = 2 (events at seq 0,1 before seq 2 session/end-seed { inherited: true })
    assert.equal(packed.manifest.lineage.isSeeded, true);
    assert.equal(packed.manifest.lineage.inheritedEventCount, 2);
    assert.equal(packed.manifest.lineage.parentSessionId, 'parent_old_1');
    assert.equal(packed.manifest.lineage.delegationDepth, 2);
    assert.equal(packed.subagentCatalog.length, 1);

    // Byte-for-byte Wisle-Cloud ManifestSchema compatibility: manifest has NO extra keys that Zod .parse() would strip!
    const cloudManifestLineageKeys = Object.keys(packed.manifest.lineage).sort();
    assert.deepEqual(cloudManifestLineageKeys, [
      'agentPreset',
      'delegationDepth',
      'inheritedEventCount',
      'isSeeded',
      'origin',
      'parentSessionId',
    ]);
    assert.equal('logicalSessionId' in packed.manifest, false);
    assert.equal(computeBundleSha256(packed.manifest), packed.bundleSha256);

    // Value-level secret redaction scrubbed both GitHub PAT and Anthropic key inside plain text!
    const rawEvents = zlib.gunzipSync(Buffer.from(packed.eventsGzipBase64, 'base64')).toString('utf8');
    assert.equal(rawEvents.includes('ghp_1234567890abcdef'), false);
    assert.equal(rawEvents.includes('sk-ant-api03-1234567890'), false);

    // Restore with sessionIdMap remapping parentSession & subagentCatalog IDs
    const targetHome = path.join(tmpDir, 'target-home');
    const restored = restoreBundleToLocalSession(packed, {
      dshHome: targetHome,
      localSessionId: 'child_new_1',
      sessionIdMap: {
        parent_old_1: 'parent_new_1',
        sub_old_1: 'sub_new_1',
      },
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.lineage.isSeeded, true);
    assert.equal(restored.lineage.inheritedEventCount, 2);
    assert.equal(restored.lineage.parentSession, 'parent_new_1');
    assert.equal(restored.lineage.subagentCatalog.length, 1);
    assert.equal(restored.lineage.subagentCatalog[0].sessionId, 'sub_new_1');

    const lines = decodeSessionLogBytes(fs.readFileSync(restored.sessionPath), true)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(lines[0].isSeeded, true);
    assert.equal(lines[0].parentSession, 'parent_new_1');
    assert.equal(lines[0].delegationDepth, 2);
    const catalogEv = lines.find((l) => l.type === 'subagent/catalog');
    assert.equal(catalogEv.data.entries[0].id, 'sub_new_1');
    assert.equal(catalogEv.data.entries[0].parentSessionId, 'child_new_1');

    // Target session collision check happens BEFORE writing any attachment blobs
    const collideHome = path.join(tmpDir, 'collide-home');
    const existingDir = path.join(collideHome, 'sessions', projectKey(sourceCwd), encodeSegment('collide_id'));
    fs.mkdirSync(existingDir, { recursive: true });
    assert.throws(
      () => restoreBundleToLocalSession(packed, { dshHome: collideHome, localSessionId: 'collide_id', targetCwd: sourceCwd }),
      { code: 'SESSION_ALREADY_EXISTS' },
    );
    const orphanBlob = path.join(collideHome, 'attachments', 'v1', 'objects', imgSha.slice(0, 2), imgSha);
    assert.equal(fs.existsSync(orphanBlob), false, 'No orphan attachments may be written on collision');
  });
});

test('portable-bundle redacts top-level event fields, title, workspaceRef.gitRemoteUrl, and modelContext, and clamps export delegationDepth', async () => {
  await withOwnedTempDir('wisle-bundle-redact-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const sessionDir = path.join(dshHome, 'sessions', '_no-cwd', encodeSegment('ses_redact'));
    fs.mkdirSync(sessionDir, { recursive: true });

    const pat = 'ghp_1234567890abcdef1234567890abcdef1234';
    const headerLine = JSON.stringify({
      type: 'session', version: 4, id: 'ses_redact', createdAt: 1, isSeeded: false, delegationDepth: -5,
    });
    const events = [
      JSON.stringify({ type: 'session/title', seq: 0, time: 2, data: { title: `Fix token ${pat}` } }),
      JSON.stringify({ type: 'user/message', seq: 1, time: 3, surfaceOp: { note: `top ${pat}` }, data: { text: 'ok' } }),
    ].join('\n');
    fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl'), `${headerLine}\n${events}\n`, 'utf8');

    const packed = packLocalSessionToBundle({
      dshHome,
      sessionId: 'ses_redact',
      spaceId: 'spc_1',
      workspaceRef: { mode: 'git', gitRemoteUrl: `https://${pat}@github.com/org/repo.git`, branch: 'main' },
      modelContext: { provider: 'openai', apiKey: pat },
    });

    assert.equal(packed.manifest.title.includes(pat), false);
    assert.equal(packed.manifest.workspaceRef.gitRemoteUrl.includes(pat), false);
    assert.equal(JSON.stringify(packed.manifest.modelContext).includes(pat), false);
    assert.equal(packed.manifest.lineage.delegationDepth, 0);
    const rawEvents = zlib.gunzipSync(Buffer.from(packed.eventsGzipBase64, 'base64')).toString('utf8');
    assert.equal(rawEvents.includes(pat), false, 'Top-level surfaceOp secret must be redacted');
  });
});

test('portable-bundle blocks zstd bomb, unknown codec, attachment caps, prototype pollution, negative depth, and rolls back failed attachment writes', async () => {
  await withOwnedTempDir('wisle-bundle-hardening-', async (tmpDir) => {
    // 1) Multi-frame zstd output cap
    const multiFrame = encodeSessionLogZstd(
      JSON.stringify({ type: 'session', version: 4, id: 's1', createdAt: 1 }),
      `${'x'.repeat(2000)}\n`,
    );
    assert.throws(
      () => decodeSessionLogBytes(multiFrame, true, 512),
      { code: 'BUNDLE_TOO_LARGE' },
    );

    // 2) Prepare a valid baseline bundle
    const dshHome = path.join(tmpDir, 'src-home');
    const sessionDir = path.join(dshHome, 'sessions', '_no-cwd', encodeSegment('ses_hard'));
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'session.v4.jsonl'),
      `${JSON.stringify({ type: 'session', version: 4, id: 'ses_hard', createdAt: 1, isSeeded: false, delegationDepth: 0 })}\n`
      + `${JSON.stringify({ type: 'subagent/catalog', seq: 0, time: 2, data: { entries: [{ id: 'toString', parentSessionId: 'constructor' }] } })}\n`,
    );
    const packed = packLocalSessionToBundle({ dshHome, sessionId: 'ses_hard', spaceId: 'spc_h' });

    // 3) Reject unknown codec
    const badCodecManifest = { ...packed.manifest, eventsDigest: { ...packed.manifest.eventsDigest, codec: 'lz4' } };
    assert.throws(
      () => restoreBundleToLocalSession({ ...packed, manifest: badCodecManifest, bundleSha256: computeBundleSha256(badCodecManifest) }, { dshHome: path.join(tmpDir, 'dst1') }),
      { code: 'VALIDATION_ERROR' },
    );

    // 4) Reject negative / >64 delegationDepth on import
    const negDepthManifest = { ...packed.manifest, lineage: { ...packed.manifest.lineage, delegationDepth: -1 } };
    assert.throws(
      () => restoreBundleToLocalSession({ ...packed, manifest: negDepthManifest, bundleSha256: computeBundleSha256(negDepthManifest) }, { dshHome: path.join(tmpDir, 'dst2') }),
      { code: 'VALIDATION_ERROR' },
    );

    // 5) Reject >128 attachments on import
    const manyAtts = Array.from({ length: 129 }, (_, idx) => ({
      attachmentId: `att_${idx}`, sha256: sha256Hex(`b_${idx}`), kind: 'image', bytes: 2,
    }));
    const manyManifest = { ...packed.manifest, attachments: manyAtts };
    assert.throws(
      () => restoreBundleToLocalSession({ ...packed, manifest: manyManifest, bundleSha256: computeBundleSha256(manyManifest), blobs: {} }, { dshHome: path.join(tmpDir, 'dst3') }),
      { code: 'BUNDLE_TOO_LARGE' },
    );

    // 6) Prototype-safe sessionIdMap: 'toString'/'constructor' IDs are not replaced with Object.prototype functions
    const protoDst = path.join(tmpDir, 'dst-proto');
    const protoRes = restoreBundleToLocalSession(packed, {
      dshHome: protoDst,
      localSessionId: 'ses_proto_ok',
      sessionIdMap: { other: 'mapped_ok' },
    });
    const protoLines = decodeSessionLogBytes(fs.readFileSync(protoRes.sessionPath), true).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(protoLines[1].data.entries[0].id, 'toString');
    assert.equal(protoLines[1].data.entries[0].parentSessionId, 'constructor');

    // Invalid sessionIdMap value throws VALIDATION_ERROR
    assert.throws(
      () => restoreBundleToLocalSession(packed, { dshHome: path.join(tmpDir, 'dst-badmap'), sessionIdMap: { a: '../escape' } }),
      { code: 'VALIDATION_ERROR' },
    );

    // 7) Attachment write failure (2nd attachment target is a directory / dangling symlink) rolls back 1st attachment
    const blob1 = Buffer.from('blob-one');
    const blob2 = Buffer.from('blob-two');
    const sha1 = sha256Hex(blob1);
    const sha2 = sha256Hex(blob2);
    const twoAttManifest = {
      ...packed.manifest,
      attachments: [
        { attachmentId: 'att_1', sha256: sha1, kind: 'image', mediaType: 'image/png', bytes: blob1.byteLength },
        { attachmentId: 'att_2', sha256: sha2, kind: 'image', mediaType: 'image/png', bytes: blob2.byteLength },
      ],
    };
    const twoAttBundle = {
      ...packed,
      manifest: twoAttManifest,
      bundleSha256: computeBundleSha256(twoAttManifest),
      blobs: { [sha1]: blob1.toString('base64'), [sha2]: blob2.toString('base64') },
    };
    const rbHome = path.join(tmpDir, 'dst-rollback');
    // Plant a directory at 2nd attachment leaf to trigger BUNDLE_PATH_TRAVERSAL mid-write
    const badLeaf2 = path.join(rbHome, 'attachments', 'v1', 'objects', sha2.slice(0, 2), sha2);
    fs.mkdirSync(badLeaf2, { recursive: true });
    assert.throws(
      () => restoreBundleToLocalSession(twoAttBundle, { dshHome: rbHome, localSessionId: 'ses_rb' }),
      { code: 'BUNDLE_PATH_TRAVERSAL' },
    );
    const att1Path = path.join(rbHome, 'attachments', 'v1', 'objects', sha1.slice(0, 2), sha1);
    assert.equal(fs.existsSync(att1Path), false, 'First attachment must be rolled back when second attachment fails');
  });
});

test('decodeStrictBase64 enforces strict alphabet, whitespace, padding, and size limits without regex copies', () => {
  assert.deepEqual(decodeStrictBase64('', 'empty'), Buffer.alloc(0));
  assert.deepEqual(decodeStrictBase64('   \r\n\t  ', 'ws-only'), Buffer.alloc(0));

  const samples = [
    Buffer.from('a'),
    Buffer.from('ab'),
    Buffer.from('abc'),
    Buffer.from('hello world! 0123456789+/='),
    crypto.randomBytes(4099),
  ];
  for (const buf of samples) {
    const b64 = buf.toString('base64');
    assert.deepEqual(decodeStrictBase64(b64, 'clean'), buf);
    const wrapped = b64.replace(/(.{17})/g, '$1\r\n \t');
    assert.deepEqual(decodeStrictBase64(wrapped, 'wrapped'), buf);
  }

  for (const bad of ['abc', 'ab=c', 'a===', '====', 'ab==cd', 'ab=cd', '!!!!', 'YWJj$', 'YWJj\u00ff']) {
    assert.throws(() => decodeStrictBase64(bad, 'bad'), { code: 'VALIDATION_ERROR' });
  }
  assert.throws(() => decodeStrictBase64(/** @type {any} */ (123), 'num'), { code: 'VALIDATION_ERROR' });
  assert.throws(
    () => decodeStrictBase64(Buffer.alloc(32, 7).toString('base64'), 'big', 16, 'BUNDLE_TOO_LARGE'),
    { code: 'BUNDLE_TOO_LARGE' },
  );
  // Invalid base64 still fails with VALIDATION_ERROR even if longer than maxBytes
  assert.throws(
    () => decodeStrictBase64('!'.repeat(100), 'bad-big', 8, 'BUNDLE_TOO_LARGE'),
    { code: 'VALIDATION_ERROR' },
  );
});

test('portable-bundle worker executes pack/restore off-thread, transfers upload JSON bytes, preserves error codes, and rolls back on failure', async () => {
  await withOwnedTempDir('wisle-bundle-worker-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const sourceCwd = path.join(tmpDir, 'repo');
    const sourceSessionId = 'worker_ses_1';
    const sessionDir = path.join(dshHome, 'sessions', projectKey(sourceCwd), encodeSegment(sourceSessionId));
    fs.mkdirSync(sessionDir, { recursive: true });

    const imgBytes = Buffer.from('worker-png-bytes-123456');
    const imgSha = sha256Hex(imgBytes);
    const objDir = path.join(dshHome, 'attachments', 'v1', 'objects', imgSha.slice(0, 2));
    fs.mkdirSync(objDir, { recursive: true });
    fs.writeFileSync(path.join(objDir, imgSha), imgBytes);

    const headerLine = JSON.stringify({
      type: 'session',
      version: 4,
      id: sourceSessionId,
      createdAt: 1700001000000,
      cwd: sourceCwd,
      isSeeded: false,
      delegationDepth: 0,
    });
    const eventsText = [
      JSON.stringify({
        type: 'subagent/catalog',
        seq: 0,
        time: 1700001001000,
        data: { entries: [{ sessionId: 'child_orig', name: 'WorkerChild', status: 'done' }] },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1700001002000,
        data: {
          text: 'Check worker',
          apiKey: 'secret-token-value',
          attachments: [{ attachmentId: `sha256:${imgSha}`, kind: 'image', mediaType: 'image/png' }],
        },
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), encodeSessionLogZstd(headerLine, eventsText));

    // 1) serializeUploadPayload: true returns zero-copy Uint8Array without raw blobs/eventsGzipBase64
    const packedUpload = await packLocalSessionToBundleAsync({
      dshHome,
      sessionId: sourceSessionId,
      spaceId: 'spc_w',
      now: () => 1700001010000,
      serializeUploadPayload: true,
    });
    assert.equal(packedUpload.uploadBodyBytes instanceof Uint8Array, true);
    assert.equal(packedUpload.eventsGzipBase64, undefined);
    assert.equal(packedUpload.blobs, undefined);
    const parsedUpload = JSON.parse(Buffer.from(packedUpload.uploadBodyBytes).toString('utf8'));
    assert.equal(parsedUpload.bundleSha256, packedUpload.bundleSha256);
    assert.equal(parsedUpload.manifest.sessionId, sourceSessionId);
    assert.equal(parsedUpload.blobs[imgSha], imgBytes.toString('base64'));
    assert.equal(zlib.gunzipSync(Buffer.from(parsedUpload.eventsGzipBase64, 'base64')).toString('utf8').includes('secret-token-value'), false);

    // 2) Full async pack + restore with subagentCatalog remap (single-pass, no redundant JSON.parse)
    const packedFull = await packLocalSessionToBundleAsync({
      dshHome,
      sessionId: sourceSessionId,
      spaceId: 'spc_w',
      now: () => 1700001010000,
    });
    const targetHome = path.join(tmpDir, 'target-home');
    const restored = await restoreBundleToLocalSessionAsync(packedFull, {
      dshHome: targetHome,
      localSessionId: 'restored_worker_ses',
      sessionIdMap: { child_orig: 'child_remapped' },
      now: () => 1700001020000,
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.eventCount, 2);
    assert.equal(restored.attachmentCount, 1);
    assert.deepEqual(restored.lineage.subagentCatalog, [{ sessionId: 'child_remapped', name: 'WorkerChild', status: 'done' }]);

    // 3) Error codes preserved across worker boundary
    await assert.rejects(
      restoreBundleToLocalSessionAsync({ ...packedFull, bundleSha256: '0'.repeat(64) }, { dshHome: path.join(tmpDir, 'err-1') }),
      { code: 'BUNDLE_INTEGRITY_ERROR' },
    );
    await assert.rejects(
      restoreBundleToLocalSessionAsync(packedFull, { dshHome: path.join(tmpDir, 'err-2'), targetCwd: '/tmp/../escape' }),
      { code: 'BUNDLE_PATH_TRAVERSAL' },
    );
    const tooManyManifest = {
      ...packedFull.manifest,
      attachments: Array.from({ length: 129 }, (_, idx) => ({
        attachmentId: `att_${idx}`, sha256: sha256Hex(`x_${idx}`), kind: 'image', bytes: 1,
      })),
    };
    await assert.rejects(
      restoreBundleToLocalSessionAsync(
        { ...packedFull, manifest: tooManyManifest, bundleSha256: computeBundleSha256(tooManyManifest), blobs: {} },
        { dshHome: path.join(tmpDir, 'err-3') },
      ),
      { code: 'BUNDLE_TOO_LARGE' },
    );
    await assert.rejects(
      restoreBundleToLocalSessionAsync(packedFull, { dshHome: targetHome, localSessionId: 'restored_worker_ses' }),
      { code: 'SESSION_ALREADY_EXISTS' },
    );

    // 4) Rollback on attachment write failure via worker
    const rbHome = path.join(tmpDir, 'err-rb');
    const badLeaf = path.join(rbHome, 'attachments', 'v1', 'objects', imgSha.slice(0, 2), imgSha);
    fs.mkdirSync(badLeaf, { recursive: true });
    await assert.rejects(
      restoreBundleToLocalSessionAsync(packedFull, { dshHome: rbHome, localSessionId: 'rb_ses' }),
      { code: 'BUNDLE_PATH_TRAVERSAL' },
    );
    assert.equal(fs.existsSync(path.join(rbHome, 'sessions')), false);
  });
});

test('portable-bundle aborts a stale upload, refuses an empty receipt and only allows one writer per copy', async () => {
  await withOwnedTempDir('wisle-bundle-bound-', async (tmp) => {
    const src = path.join(tmp, 'sessions', '_no-cwd', 'local');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'session.v4.jsonl'), [
      JSON.stringify({ type: 'session', id: 'local', version: 4, createdAt: 1 }),
      JSON.stringify({ type: 'user/message', seq: 0, time: 2, data: { text: 'copy once' }, surfaceOp: 'append' }),
    ].join('\n') + '\n');
    const { createPhase2CloudOps } = require('./cloud-phase2-ops');
    let active = 'first';
    let calls = 0;
    const ops = createPhase2CloudOps(/** @type {any} */ ({
      getActiveSession: () => ({ userId: 'qa', accessToken: 'qa', serverOrigin: 'https://cloud.example' }),
      getDefaultDshHome: () => tmp, getActiveSpaceId: () => active,
      now: Date.now, clientVersion: 'test', apiClient: { importSessionBundle: () => { calls++; return {}; } },
    }));
    const stale = ops.exportSessionToCloud({ sessionId: 'local' });
    active = 'second';
    await assert.rejects(stale, { code: 'CLOUD_SESSION_CHANGED' });
    assert.equal(calls, 0);
    await assert.rejects(ops.exportSessionToCloud({ sessionId: 'local' }), { code: 'SESSION_BUNDLE_IMPORT_FAILED' });
    assert.equal(calls, 1);
    ops.closeLedger();
    const packed = await packLocalSessionToBundleAsync({ dshHome: tmp, sessionId: 'local' });
    const workers = [createPortableBundleWorker(), createPortableBundleWorker()];
    const opts = { dshHome: tmp, localSessionId: 'copy' };
    try {
      const outcomes = await Promise.allSettled(workers.map((worker) => worker.restore(packed, opts)));
      assert.equal(outcomes.filter((s) => s.status === 'fulfilled').length, 1);
      assert.equal(outcomes.find((s) => s.status === 'rejected')?.reason.code, 'SESSION_ALREADY_EXISTS');
      assert.equal(packLocalSessionToBundle({ dshHome: tmp, sessionId: 'copy' }).manifest.eventsDigest.eventCount, 1);
      await workers[0].pause();
      const interrupted = workers[0].restore(packed, { ...opts, localSessionId: 'after-stop' });
      const rejected = assert.rejects(interrupted, /cancelled by caller/);
      await workers[0].pause('cancelled by caller');
      await rejected;
      assert.equal(fs.existsSync(path.join(tmp, 'sessions', '_no-cwd', 'after-stop')), false);
    } finally { await Promise.all(workers.map((worker) => worker.close())); }
  });
});

test('portable-bundle worker enforces resourceLimits, idle auto-recycle, pause/resume, and close', async (t) => {
  const worker = createPortableBundleWorker({ idleTimeoutMs: 50 });
  t.after(() => worker.close());
  assert.equal(worker.resourceLimits.maxOldGenerationSizeMb, DEFAULT_BUNDLE_WORKER_RESOURCE_LIMITS.maxOldGenerationSizeMb);
  assert.equal(worker.isActive(), false);

  await assert.rejects(
    worker.pack({ dshHome: path.join(__dirname, '__nonexistent_dsh_home__'), sessionId: 'missing' }),
    { code: 'SESSION_NOT_FOUND' },
  );
  assert.equal(worker.isActive(), true);

  // Idle auto-recycle terminates worker
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(worker.isActive(), false);

  // Respawns lazily after idle recycle
  await assert.rejects(
    worker.pack({ dshHome: path.join(__dirname, '__nonexistent_dsh_home__'), sessionId: 'missing2' }),
    { code: 'SESSION_NOT_FOUND' },
  );
  assert.equal(worker.isActive(), true);

  // Explicit pause is non-terminal
  await worker.pause();
  assert.equal(worker.isActive(), false);
  await assert.rejects(
    worker.pack({ dshHome: path.join(__dirname, '__nonexistent_dsh_home__'), sessionId: 'missing3' }),
    { code: 'SESSION_NOT_FOUND' },
  );
  assert.equal(worker.isActive(), true);

  // close() is terminal
  await worker.close();
  assert.equal(worker.isActive(), false);
  await assert.rejects(worker.pack({ sessionId: 'x' }), /closed/);
});

test('asarUnpack ships the whole portable-bundle worker import chain', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const unpacked = new Set(pkg.build.asarUnpack);
  const seen = new Set();
  const queue = [path.join(__dirname, 'portable-bundle-worker.js')];
  while (queue.length) {
    let file = queue.pop();
    if (!fs.existsSync(file) && fs.existsSync(`${file}.js`)) {
      file = `${file}.js`;
    }
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (seen.has(rel) || !fs.existsSync(file)) continue;
    seen.add(rel);
    for (const match of fs.readFileSync(file, 'utf8').matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
      queue.push(path.resolve(path.dirname(file), match[1]));
    }
  }
  assert.ok(seen.has('src/main/cloud/portable-bundle-worker.js'));
  assert.ok(seen.has('src/main/cloud/portable-bundle.js'));
  for (const rel of seen) {
    assert.ok(unpacked.has(rel), `${rel} is imported by portable-bundle-worker but missing from build.asarUnpack`);
  }
});

test('portable-bundle preserves presentation title fallback, restores no-cwd bundles into dshHome/no-workspace, and forwards workspacePath/materialize/target metadata in exportSessionToCloud', async () => {
  await withOwnedTempDir('wisle-bundle-switch-contract-', async (tmpDir) => {
    const dshHome = path.join(tmpDir, 'dsh-home');
    const workspaceDir = path.join(tmpDir, 'my-project');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const srcSessionId = 'ses_presentation_1';
    const srcDir = path.join(dshHome, 'sessions', projectKey(workspaceDir), encodeSegment(srcSessionId));
    fs.mkdirSync(srcDir, { recursive: true });

    const headerLine = JSON.stringify({
      type: 'session',
      version: 4,
      id: srcSessionId,
      createdAt: 1700005000000,
      cwd: workspaceDir,
      isSeeded: false,
      delegationDepth: 0,
    });
    const eventsText = [
      JSON.stringify({
        type: 'session/presentation',
        seq: 0,
        time: 1700005001000,
        data: { owner: 'dsh-bots:chaojiao', title: '剁椒大肥鱼' },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1700005002000,
        data: { text: '准备切换到云端' },
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(srcDir, 'session.v4.jsonl'), `${headerLine}\n${eventsText}`, 'utf8');

    // 1) presentation.title fallback without mutating ManifestSchema
    const packed = packLocalSessionToBundle({
      dshHome,
      sessionId: srcSessionId,
      spaceId: 'spc_switch',
      cwd: workspaceDir,
    });
    assert.equal(packed.manifest.title, '剁椒大肥鱼');
    assert.equal(packed.bundleSha256, computeBundleSha256(packed.manifest));

    // 2) restoreBundleToLocalSession without targetCwd uses <dshHome>/no-workspace (valid non-empty header.cwd)
    const dstHome = path.join(tmpDir, 'dst-home');
    const restored = restoreBundleToLocalSession(packed, {
      dshHome: dstHome,
      localSessionId: 'ses_restored_scratch',
    });
    const expectedScratchCwd = path.join(dstHome, 'no-workspace');
    assert.equal(restored.cwd, expectedScratchCwd);
    assert.equal(fs.existsSync(expectedScratchCwd), true);
    assert.equal(restored.sessionPath.includes(projectKey(expectedScratchCwd)), true);
    const restoredHeader = JSON.parse(
      decodeSessionLogBytes(fs.readFileSync(restored.sessionPath), true).toString('utf8').split('\n')[0],
    );
    assert.equal(restoredHeader.cwd, expectedScratchCwd);

    // 3) exportSessionToCloud accepts workspacePath fallback, forwards materialize: true outside manifest, and normalizes target metadata
    const { createPhase2CloudOps } = require('./cloud-phase2-ops');
    let capturedUploadJson = null;
    const ops = createPhase2CloudOps(/** @type {any} */ ({
      getActiveSession: () => ({ userId: 'u_1', accessToken: 'tok_1', serverOrigin: 'https://cloud.example' }),
      getDefaultDshHome: () => dshHome,
      getActiveSpaceId: () => 'spc_switch',
      now: () => 1700005010000,
      clientVersion: '0.4.0',
      apiClient: {
        async importSessionBundle(_origin, _token, _spaceId, bodyBytes) {
          capturedUploadJson = JSON.parse(Buffer.from(bodyBytes).toString('utf8'));
          return {
            sessionId: 'ses_cloud_new_1',
            spaceId: 'spc_switch',
            bundleId: 'bnd_1',
            bundleSha256: capturedUploadJson.bundleSha256,
            materialized: true,
            targetMode: 'cloud-sandbox',
            executionTarget: { kind: 'sandbox' },
            session: {
              sessionId: 'ses_cloud_new_1',
              spaceId: 'spc_switch',
              title: capturedUploadJson.manifest.title,
              targetMode: 'cloud-sandbox',
              executionTarget: { kind: 'sandbox' },
            },
          };
        },
      },
    }));
    try {
      const exported = await ops.exportSessionToCloud({
        sessionId: srcSessionId,
        workspacePath: workspaceDir,
      });
      assert.ok(capturedUploadJson);
      assert.equal(capturedUploadJson.materialize, true);
      assert.equal('materialize' in capturedUploadJson.manifest, false);
      assert.equal(capturedUploadJson.bundleSha256, computeBundleSha256(capturedUploadJson.manifest));
      assert.equal(capturedUploadJson.manifest.title, '剁椒大肥鱼');
      assert.equal(exported.ok, true);
      assert.equal(exported.sessionId, 'ses_cloud_new_1');
      assert.equal(exported.cloudSessionId, 'ses_cloud_new_1');
      assert.equal(exported.materialized, true);
      assert.equal(exported.targetMode, 'cloud-sandbox');
      assert.deepEqual(exported.executionTarget, { kind: 'sandbox' });
    } finally {
      ops.closeLedger();
    }
  });
});
