'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir } = require('../../../shared/fs-safe');
const { createWorkspaceAuthority } = require('../../workspace-authority');
const {
  EXCLUSIONS_FILENAME,
  EXCLUDED_LOCAL_ONLY_CODE,
  normalizeExclusionRealpath,
  createCloudShareExclusionsStore,
  isPathExcluded,
  isWorkspaceExcluded,
  isSessionExcluded,
  isBotExcluded,
  filterMixedGroupOrAggregate,
  wrapWorkspaceAuthorityWithExclusions,
} = require('./cloud-share-exclusions');

test('missing exclusions file loads as clean empty set; atomic 0600 mutations persist and toggle cleanly', async () => {
  await withOwnedTempDir('wisle-excl-basic-', async (dir) => {
    const wsPrivate = path.join(dir, 'private-finances');
    const wsPublic = path.join(dir, 'public-app');
    fs.mkdirSync(wsPrivate, { recursive: true });
    fs.mkdirSync(wsPublic, { recursive: true });

    let ts = 1_797_763_800_000;
    const store = createCloudShareExclusionsStore({ userDataDir: dir, now: () => ts });
    const initial = store.load();
    assert.equal(initial.corrupt, false);
    assert.equal(initial.error, null);
    assert.deepEqual(initial.excludedWorkspaceIds, []);
    assert.deepEqual(initial.excludedWorkspaceRealpaths, []);
    assert.deepEqual(initial.excludedBotIds, []);
    assert.deepEqual(initial.excludedSessionIds, []);
    assert.equal(store.isPathExcluded(wsPrivate), false);

    // Exclude workspace, bot, and session.
    store.setWorkspaceExcluded({ workspaceId: 'ws_secret_01', path: wsPrivate, excluded: true });
    ts += 1000;
    store.setBotExcluded('bot_personal_02', true);
    ts += 1000;
    const saved = store.setSessionExcluded('ses_private_03', true);
    assert.equal(saved.corrupt, false);
    assert.equal(saved.updatedAtMs, 1_797_763_802_000);
    assert.deepEqual(saved.excludedWorkspaceIds, ['ws_secret_01']);
    assert.deepEqual(saved.excludedBotIds, ['bot_personal_02']);
    assert.deepEqual(saved.excludedSessionIds, ['ses_private_03']);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(dir, EXCLUSIONS_FILENAME)).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Fresh store instance reads persisted state identically.
    const reloaded = createCloudShareExclusionsStore({ userDataDir: dir });
    assert.equal(reloaded.isWorkspaceExcluded({ workspaceId: 'ws_secret_01' }), true);
    assert.equal(reloaded.isWorkspaceExcluded({ path: path.join(wsPrivate, 'subdir', 'tax.csv') }), true);
    assert.equal(reloaded.isWorkspaceExcluded({ workspaceId: 'ws_pub', path: wsPublic }), false);
    assert.equal(reloaded.isBotExcluded('bot_personal_02'), true);
    assert.equal(reloaded.isBotExcluded('bot_other'), false);

    // Sibling path with shared prefix string must NOT match excluded dir.
    const siblingPrefix = `${wsPrivate}-public`;
    fs.mkdirSync(siblingPrefix, { recursive: true });
    assert.equal(reloaded.isPathExcluded(siblingPrefix), false);

    // Toggle off workspace exclusion.
    reloaded.setWorkspaceExcluded({ workspaceId: 'ws_secret_01', path: wsPrivate, excluded: false });
    assert.equal(reloaded.isWorkspaceExcluded({ workspaceId: 'ws_secret_01', path: wsPrivate }), false);
  });
});

test('corrupt, invalid-schema, or symlinked exclusions JSON returns { corrupt: true, error } and halts fail-closed', async () => {
  await withOwnedTempDir('wisle-excl-corrupt-', async (dir) => {
    const ws = path.join(dir, 'allowed');
    fs.mkdirSync(ws, { recursive: true });
    const authority = createWorkspaceAuthority({ workspace: ws });
    const store = createCloudShareExclusionsStore({ userDataDir: dir });
    const wrapped = wrapWorkspaceAuthorityWithExclusions(authority, store);

    const corruptPayloads = [
      '{not-json',
      '[]',
      JSON.stringify({ version: 2, excludedWorkspaceIds: [], excludedWorkspaceRealpaths: [], excludedBotIds: [], excludedSessionIds: [] }),
      JSON.stringify({ version: 1, excludedWorkspaceIds: 'not-an-array', excludedWorkspaceRealpaths: [], excludedBotIds: [], excludedSessionIds: [] }),
      JSON.stringify({ version: 1, excludedWorkspaceIds: [123], excludedWorkspaceRealpaths: [], excludedBotIds: [], excludedSessionIds: [] }),
      JSON.stringify({ version: 1, excludedWorkspaceIds: [], excludedWorkspaceRealpaths: [], excludedBotIds: [], excludedSessionIds: [], updatedAtMs: 'bad' }),
    ];

    for (const badContent of corruptPayloads) {
      fs.writeFileSync(store.filePath, badContent, 'utf8');
      const loaded = store.load();
      assert.equal(loaded.corrupt, true, `must mark corrupt: ${badContent}`);
      assert.ok(loaded.error);
      assert.equal(store.isCorrupt(), true);
      assert.equal(store.isPathExcluded(ws), true, 'corrupt store must fail-closed on path check');
      assert.equal(store.isWorkspaceExcluded({ workspaceId: 'any', path: ws }), true);
      assert.equal(store.isBotExcluded('any_bot'), true);
      assert.equal(store.isSessionExcluded({ sessionId: 'any_ses', cwd: ws }), true);
      assert.equal(filterMixedGroupOrAggregate(store, { method: 'bots.groups.read', groupMemberBotIds: ['b1'] }).allowed, false);
      assert.equal(filterMixedGroupOrAggregate(store, { method: 'bots.groups.read', groupMemberBotIds: ['b1'] }).code, EXCLUDED_LOCAL_ONLY_CODE);
      assert.deepEqual(wrapped.authorizedRoots(), []);
      assert.equal(wrapped.authorizedRoot(), null);
      assert.throws(
        () => wrapped.resolveAuthorizedCwd(ws),
        (/** @type {any} */ err) => err?.code === EXCLUDED_LOCAL_ONLY_CODE,
      );
      assert.throws(
        () => store.setBotExcluded('b1', true),
        (/** @type {any} */ err) => err?.code === 'EXCLUSIONS_CORRUPT',
      );
    }

    // Explicit reset recovers from corrupt state.
    const resetState = store.reset();
    assert.equal(resetState.corrupt, false);
    assert.equal(store.isPathExcluded(ws), false);
    assert.equal(wrapped.resolveAuthorizedCwd(ws), fs.realpathSync.native(ws));
  });
});

test('Win32 identityKey normalization unifies drive letters, lowercasing, forward slashes, and \\\\?\\ / \\\\?\\UNC\\ prefixes', () => {
  const excludedState = {
    corrupt: false,
    error: null,
    version: 1,
    excludedWorkspaceIds: [],
    excludedWorkspaceRealpaths: [
      'C:\\Users\\Alice\\Private-Repo',
      '\\\\?\\UNC\\FileSrv\\Share\\Secrets',
    ],
    excludedBotIds: [],
    excludedSessionIds: [],
    updatedAtMs: 1,
  };

  assert.equal(
    normalizeExclusionRealpath('\\\\?\\C:\\Users\\ALICE\\Private-Repo\\', { platform: 'win32', resolveRealpath: false }),
    'c:\\users\\alice\\private-repo',
  );
  assert.equal(
    isPathExcluded(excludedState, 'c:/users/alice/private-repo/src/index.ts', { platform: 'win32' }),
    true,
  );
  assert.equal(
    isPathExcluded(excludedState, '\\\\?\\c:\\USERS\\ALICE\\PRIVATE-REPO\\sub\\file.txt', { platform: 'win32' }),
    true,
  );
  assert.equal(
    isPathExcluded(excludedState, '\\\\filesrv\\share\\secrets\\doc.md', { platform: 'win32' }),
    true,
  );
  assert.equal(
    isPathExcluded(excludedState, 'C:\\Users\\Alice\\Private-Repo-Public\\index.ts', { platform: 'win32' }),
    false,
  );
});

test('wrapWorkspaceAuthorityWithExclusions rejects excluded workspaces, nested subdirs, and symlinks escaping into excluded paths with EXCLUDED_LOCAL_ONLY', async () => {
  await withOwnedTempDir('wisle-excl-authority-', async (dir) => {
    const allowedParent = path.join(dir, 'projects');
    const allowedChild = path.join(allowedParent, 'public-app');
    const excludedSubdir = path.join(allowedParent, 'private-sub');
    const excludedSibling = path.join(dir, 'excluded-sibling');
    const unrelatedOutside = path.join(dir, 'unrelated-outside');
    for (const d of [allowedChild, excludedSubdir, excludedSibling, unrelatedOutside]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(allowedChild, 'ok.txt'), 'ok', 'utf8');
    fs.writeFileSync(path.join(excludedSubdir, 'secret.txt'), 'nested-secret', 'utf8');
    fs.writeFileSync(path.join(excludedSibling, 'secret.txt'), 'sibling-secret', 'utf8');
    fs.writeFileSync(path.join(unrelatedOutside, 'outside.txt'), 'outside', 'utf8');

    const baseAuthority = createWorkspaceAuthority({
      workspace: allowedParent,
      extraWorkspaces: [excludedSibling],
    });
    const store = createCloudShareExclusionsStore({ userDataDir: dir });
    store.setWorkspaceExcluded({ workspaceId: 'ws_sub', path: excludedSubdir, excluded: true });
    store.setWorkspaceExcluded({ workspaceId: 'ws_sib', path: excludedSibling, excluded: true });

    const wrapped = wrapWorkspaceAuthorityWithExclusions(baseAuthority, store);

    // Excluded root is omitted from authorizedRoots().
    assert.deepEqual(wrapped.authorizedRoots(), [fs.realpathSync.native(allowedParent)]);
    assert.equal(wrapped.resolveAuthorizedCwd(allowedChild), fs.realpathSync.native(allowedChild));
    assert.equal(wrapped.resolveInside(allowedChild, 'ok.txt'), path.join(fs.realpathSync.native(allowedChild), 'ok.txt'));

    // Excluded sibling workspace and excluded nested subdir throw EXCLUDED_LOCAL_ONLY.
    assert.throws(
      () => wrapped.resolveAuthorizedCwd(excludedSibling),
      (/** @type {any} */ err) => err?.code === EXCLUDED_LOCAL_ONLY_CODE,
    );
    assert.throws(
      () => wrapped.resolveAuthorizedCwd(excludedSubdir),
      (/** @type {any} */ err) => err?.code === EXCLUDED_LOCAL_ONLY_CODE,
    );
    assert.throws(
      () => wrapped.resolveInside(allowedParent, 'private-sub/secret.txt'),
      (/** @type {any} */ err) => err?.code === EXCLUDED_LOCAL_ONLY_CODE,
    );

    // Unrelated unauthorized path returns null (not EXCLUDED_LOCAL_ONLY).
    assert.equal(wrapped.resolveAuthorizedCwd(unrelatedOutside), null);

    // Symlink escape tests (skip gracefully if host lacks symlink privilege).
    let linksSupported = false;
    try {
      fs.symlinkSync(path.join(excludedSubdir, 'secret.txt'), path.join(allowedChild, 'link-nested-secret.txt'));
      fs.symlinkSync(excludedSibling, path.join(allowedChild, 'link-sibling-dir'), process.platform === 'win32' ? 'junction' : 'dir');
      fs.symlinkSync(path.join(excludedSibling, 'future-file.txt'), path.join(allowedChild, 'link-dangling-excluded.txt'));
      linksSupported = true;
    } catch {
      /* Symlink privilege unavailable on unprivileged Windows host. */
    }
    if (linksSupported) {
      assert.equal(isPathExcluded(store, path.join(allowedChild, 'link-nested-secret.txt')), true);
      assert.equal(isPathExcluded(store, path.join(allowedChild, 'link-sibling-dir', 'secret.txt')), true);
      assert.equal(isPathExcluded(store, path.join(allowedChild, 'link-sibling-dir', 'nonexistent.txt')), true);
      assert.equal(isPathExcluded(store, path.join(allowedChild, 'link-dangling-excluded.txt')), true);

      assert.throws(
        () => wrapped.resolveInside(allowedChild, 'link-nested-secret.txt'),
        (/** @type {any} */ err) => err?.code === EXCLUDED_LOCAL_ONLY_CODE,
      );
      assert.throws(
        () => wrapped.resolveInside(allowedChild, 'link-sibling-dir/secret.txt'),
        (/** @type {any} */ err) => err?.code === EXCLUDED_LOCAL_ONLY_CODE,
      );
      assert.throws(
        () => wrapped.resolveInside(allowedChild, 'link-sibling-dir/new-file.txt'),
        (/** @type {any} */ err) => err?.code === EXCLUDED_LOCAL_ONLY_CODE,
      );
      assert.throws(
        () => wrapped.resolveInside(allowedChild, 'link-dangling-excluded.txt'),
        (/** @type {any} */ err) => err?.code === EXCLUDED_LOCAL_ONLY_CODE,
      );
    }
  });
});

test('isSessionExcluded recursively walks full parentSessionId ancestor chain with cycle guard and fail-closed resolution', async () => {
  await withOwnedTempDir('wisle-excl-sessions-', async (dir) => {
    const allowedDir = path.join(dir, 'allowed');
    const excludedDir = path.join(dir, 'excluded');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(excludedDir, { recursive: true });

    const store = createCloudShareExclusionsStore({ userDataDir: dir });
    store.setWorkspaceExcluded({ workspaceId: 'ws_excl', path: excludedDir, excluded: true });
    store.setBotExcluded('bot_excl', true);
    store.setSessionExcluded('ses_direct_excl', true);

    const sessions = {
      root_excluded_ws: { sessionId: 'root_excluded_ws', cwd: excludedDir, parentSessionId: null },
      root_excluded_bot: { sessionId: 'root_excluded_bot', cwd: allowedDir, botId: 'bot_excl', parentSessionId: null },
      root_clean: { sessionId: 'root_clean', cwd: allowedDir, workspaceId: 'ws_ok', botId: 'bot_ok', parentSessionId: null },
      mid_1: { sessionId: 'mid_1', cwd: allowedDir, parentSessionId: 'root_excluded_ws' },
      mid_2: { sessionId: 'mid_2', cwd: allowedDir, parentSessionId: 'mid_1' },
      leaf_deep: { sessionId: 'leaf_deep', cwd: allowedDir, parentSessionId: 'mid_2' },
      child_of_bot: { sessionId: 'child_of_bot', cwd: allowedDir, parentSessionId: 'root_excluded_bot' },
      child_of_clean: { sessionId: 'child_of_clean', cwd: allowedDir, parentSessionId: 'root_clean' },
      cycle_a: { sessionId: 'cycle_a', cwd: allowedDir, parentSessionId: 'cycle_b' },
      cycle_b: { sessionId: 'cycle_b', cwd: allowedDir, parentSessionId: 'cycle_a' },
      cycle_hit_a: { sessionId: 'cycle_hit_a', cwd: allowedDir, parentSessionId: 'cycle_hit_b' },
      cycle_hit_b: { sessionId: 'cycle_hit_b', cwd: excludedDir, parentSessionId: 'cycle_hit_a' },
      orphan_child: { sessionId: 'orphan_child', cwd: allowedDir, parentSessionId: 'missing_parent' },
    };
    const resolveParentSession = (id) => sessions[id] || null;

    // 4-level ancestor chain catches root excluded workspace!
    assert.equal(isSessionExcluded(store, { ...sessions.leaf_deep, resolveParentSession }), true);
    // Ancestor excluded bot caught!
    assert.equal(isSessionExcluded(store, { ...sessions.child_of_bot, resolveParentSession }), true);
    // Direct excluded sessionId caught!
    assert.equal(isSessionExcluded(store, { sessionId: 'ses_direct_excl', cwd: allowedDir, resolveParentSession }), true);
    // Clean chain allowed!
    assert.equal(isSessionExcluded(store, { ...sessions.child_of_clean, resolveParentSession }), false);

    // Cycle guard terminates without stack overflow / infinite loop.
    assert.equal(isSessionExcluded(store, { ...sessions.cycle_a, resolveParentSession }), false);
    assert.equal(isSessionExcluded(store, { ...sessions.cycle_hit_a, resolveParentSession }), true);

    // Unresolvable parentSessionId fails closed.
    assert.equal(isSessionExcluded(store, { ...sessions.orphan_child, resolveParentSession }), true);
    assert.equal(
      isSessionExcluded(store, {
        sessionId: 'child_throw',
        cwd: allowedDir,
        parentSessionId: 'p1',
        resolveParentSession: () => { throw new Error('db closed'); },
      }),
      true,
    );
    // Omitting resolveParentSession when exclusions exist & parentSessionId is set fails closed.
    assert.equal(isSessionExcluded(store, { sessionId: 'child_no_resolver', cwd: allowedDir, parentSessionId: 'root_clean' }), true);
  });
});

test('filterMixedGroupOrAggregate rejects mixed groups fail-closed and strips excluded bots from lists & all aggregate reads', async () => {
  await withOwnedTempDir('wisle-excl-bots-', async (dir) => {
    const store = createCloudShareExclusionsStore({ userDataDir: dir });
    store.setBotExcluded('bot_secret', true);

    // 1. All 8 mixed-group methods MUST reject with EXCLUDED_LOCAL_ONLY when any member is excluded.
    const blockedGroupMethods = [
      'bots.groups.read',
      'bots.groups.messages',
      'bots.groups.items',
      'bots.groups.send',
      'bots.groups.approvePlan',
      'bots.groups.newThread',
      'bots.groups.stop',
      'bots.memory.teamWrite',
      'bots.memory.team.write',
    ];
    for (const method of blockedGroupMethods) {
      const denied = store.filterMixedGroupOrAggregate({
        method,
        groupMemberBotIds: ['bot_public', 'bot_secret'],
      });
      assert.equal(denied.allowed, false, `${method} must reject mixed group`);
      assert.equal(denied.code, EXCLUDED_LOCAL_ONLY_CODE);
      assert.deepEqual(denied.excludedBotIds, ['bot_secret']);

      const allowed = store.filterMixedGroupOrAggregate({
        method,
        groupMemberBotIds: ['bot_public', 'bot_helper'],
        payload: { ok: true },
      });
      assert.equal(allowed.allowed, true, `${method} must allow clean group`);
    }

    // 2. bots.groups.list removes mixed groups while keeping clean groups.
    const groupListRes = store.filterMixedGroupOrAggregate({
      method: 'bots.groups.list',
      payload: {
        groups: [
          { id: 'grp_clean', botIds: ['bot_public', 'bot_helper'] },
          { id: 'grp_mixed', botIds: ['bot_public', 'bot_secret'] },
        ],
      },
    });
    assert.equal(groupListRes.allowed, true);
    assert.equal(groupListRes.strippedCount, 1);
    assert.deepEqual(/** @type {any} */ (groupListRes.payload).groups.map((g) => g.id), ['grp_clean']);

    // 3. bots.memory.teamRead strips excluded bot entries and clears mixed-group content.
    const teamReadStr = store.filterMixedGroupOrAggregate({
      method: 'bots.memory.teamRead',
      groupMemberBotIds: ['bot_public', 'bot_secret'],
      payload: { content: 'secret team notes' },
    });
    assert.equal(teamReadStr.allowed, true);
    assert.equal(/** @type {any} */ (teamReadStr.payload).content, '');

    // 4. Cross-bot aggregate reads strip excluded bot entries across bare arrays & wrapped objects.
    const aggregateMethods = [
      'bots.list',
      'bots.chats.search',
      'bots.roster',
      'bots.activity',
      'bots.work.list',
      'bots.items.owner.list',
      'bots.automations.list',
      'bots.access.list',
      'bots.upNext.list',
    ];
    for (const method of aggregateMethods) {
      const arrayRes = store.filterMixedGroupOrAggregate({
        method,
        payload: [
          { id: 'bot_public', botId: 'bot_public', title: 'ok' },
          { id: 'bot_secret', botId: 'bot_secret', title: 'secret' },
        ],
      });
      assert.equal(arrayRes.allowed, true, method);
      assert.equal(arrayRes.strippedCount, 1, method);
      assert.deepEqual(/** @type {any[]} */ (arrayRes.payload).map((x) => x.botId), ['bot_public']);

      const wrappedRes = store.filterMixedGroupOrAggregate({
        method,
        payload: {
          items: [
            { ownerBotId: 'bot_public', uid: 'i1' },
            { ownerBotId: 'bot_secret', uid: 'i2' },
          ],
        },
      });
      assert.equal(wrappedRes.allowed, true, method);
      assert.equal(wrappedRes.strippedCount, 1, method);
      assert.deepEqual(/** @type {any} */ (wrappedRes.payload).items.map((x) => x.uid), ['i1']);
    }
  });
});

test('security regressions: bots.memory.search hits/results filtering, nested payload.item/events exclusion, and teamRead lines/non-content redaction', async () => {
  await withOwnedTempDir('wisle-excl-sec-regress-', async (dir) => {
    const store = createCloudShareExclusionsStore({ userDataDir: dir });
    store.setBotExcluded('bot_priv', true);

    // BUG-BOT-MEMORY-SEARCH-BYPASS: strip excluded bots & mixed/unverified teams from BOTH results and hits; reject mixed team scope.
    const hits = [
      { scope: 'bot', scopeId: 'bot_pub', botId: 'bot_pub', body: 'public note' },
      { scope: 'bot', scopeId: 'bot_priv', botId: 'bot_priv', body: 'SECRET_BOT_1' },
      { scope: 'bot', scopeId: 'bot_priv', botId: null, body: 'SECRET_BOT_SCOPED' },
      { scope: 'team', scopeId: 'grp_clean', botId: null, body: 'clean team note' },
      { scope: 'team', scopeId: 'grp_mixed', botId: null, body: 'SECRET_MIXED_TEAM' },
    ];
    const searchFiltered = store.filterMixedGroupOrAggregate({
      method: 'bots.memory.search',
      allowedGroupIds: ['grp_clean'],
      excludedGroupIds: ['grp_mixed'],
      payload: { results: hits, hits },
    });
    assert.equal(searchFiltered.allowed, true);
    assert.deepEqual(/** @type {any} */ (searchFiltered.payload).results.map((h) => h.body), ['public note', 'clean team note']);
    assert.deepEqual(/** @type {any} */ (searchFiltered.payload).hits.map((h) => h.body), ['public note', 'clean team note']);

    // Direct bots.memory.search without allowedGroupIds fails closed on scope:'team' when bot exclusions exist.
    const directNoGroups = store.filterMixedGroupOrAggregate({
      method: 'bots.memory.search',
      payload: { results: hits, hits },
    });
    assert.equal(directNoGroups.allowed, true);
    assert.deepEqual(/** @type {any} */ (directNoGroups.payload).hits.map((h) => h.body), ['public note']);

    // Team-scoped mixed-group search rejects fail-closed with EXCLUDED_LOCAL_ONLY.
    const teamSearchDenied = store.filterMixedGroupOrAggregate({
      method: 'bots.memory.search',
      groupMemberBotIds: ['bot_pub', 'bot_priv'],
      payload: { scope: 'team', scopeId: 'grp_mixed', query: 'SECRET' },
    });
    assert.equal(teamSearchDenied.allowed, false);
    assert.equal(teamSearchDenied.code, EXCLUDED_LOCAL_ONLY_CODE);

    // BUG-BOT-ITEM-SHOW-NESTED-OWNER-LEAK: inspect nested payload.item & payload.events[] for excluded bots and mixed groups.
    for (const method of ['bots.items.owner.show', 'bots.items.detail', 'bots.items.show']) {
      const ownerDenied = store.filterMixedGroupOrAggregate({
        method,
        payload: { item: { uid: 'itm_1', ownerBotId: 'bot_priv', title: 'SECRET' }, events: [] },
      });
      assert.equal(ownerDenied.allowed, false, `${method} must reject nested item.ownerBotId`);
      assert.equal(ownerDenied.code, EXCLUDED_LOCAL_ONLY_CODE);

      const participantDenied = store.filterMixedGroupOrAggregate({
        method,
        payload: { item: { uid: 'itm_2', ownerBotId: 'bot_pub', participantBotIds: ['bot_pub', 'bot_priv'] }, events: [] },
      });
      assert.equal(participantDenied.allowed, false, `${method} must reject nested participantBotIds`);
      assert.equal(participantDenied.code, EXCLUDED_LOCAL_ONLY_CODE);

      const eventDenied = store.filterMixedGroupOrAggregate({
        method,
        payload: { item: { uid: 'itm_3', ownerBotId: 'bot_pub' }, events: [{ id: 1, botId: 'bot_priv', text: 'SECRET' }] },
      });
      assert.equal(eventDenied.allowed, false, `${method} must reject nested events[].botId`);
      assert.equal(eventDenied.code, EXCLUDED_LOCAL_ONLY_CODE);

      const groupDenied = store.filterMixedGroupOrAggregate({
        method,
        excludedGroupIds: ['grp_mixed'],
        allowedGroupIds: ['grp_clean'],
        payload: { item: { uid: 'itm_4', ownerBotId: 'bot_pub', groupId: 'grp_mixed' }, events: [] },
      });
      assert.equal(groupDenied.allowed, false, `${method} must reject nested item.groupId in mixed group`);
      assert.equal(groupDenied.code, EXCLUDED_LOCAL_ONLY_CODE);

      const cleanAllowed = store.filterMixedGroupOrAggregate({
        method,
        excludedGroupIds: ['grp_mixed'],
        allowedGroupIds: ['grp_clean'],
        payload: { item: { uid: 'itm_ok', ownerBotId: 'bot_pub', groupId: 'grp_clean' }, events: [{ id: 1, botId: 'bot_pub' }] },
      });
      assert.equal(cleanAllowed.allowed, true, `${method} must allow clean item`);
    }

    // BUG-BOT-TEAMREAD-LINES-AND-NOCONTENT-LEAK: blank content, lines, entries, chunks and drop arbitrary fields on direct call.
    const teamReadFull = store.filterMixedGroupOrAggregate({
      method: 'bots.memory.teamRead',
      groupMemberBotIds: ['bot_pub', 'bot_priv'],
      payload: { groupId: 'grp_mixed', content: 'SECRET_TEAM', lines: ['SECRET_LINE_1', 'SECRET_LINE_2'], entries: [{ text: 'SECRET' }], chunks: ['c1'], markdown: 'SECRET_MD' },
    });
    assert.equal(teamReadFull.allowed, true);
    assert.equal(/** @type {any} */ (teamReadFull.payload).content, '');
    assert.deepEqual(/** @type {any} */ (teamReadFull.payload).lines, []);
    assert.deepEqual(/** @type {any} */ (teamReadFull.payload).entries, []);
    assert.deepEqual(/** @type {any} */ (teamReadFull.payload).chunks, []);
    assert.equal(/** @type {any} */ (teamReadFull.payload).markdown, undefined);

    const teamReadNoContent = store.filterMixedGroupOrAggregate({
      method: 'bots.memory.team.read',
      groupMemberBotIds: ['bot_pub', 'bot_priv'],
      payload: { lines: ['SECRET_ONLY_LINES'], markdown: 'SECRET_MD' },
    });
    assert.equal(teamReadNoContent.allowed, true);
    assert.equal(/** @type {any} */ (teamReadNoContent.payload).content, '');
    assert.deepEqual(/** @type {any} */ (teamReadNoContent.payload).lines, []);
    assert.equal(/** @type {any} */ (teamReadNoContent.payload).markdown, undefined);

    // Non-object/non-string/non-array teamRead payload fails closed.
    const teamReadBadShape = store.filterMixedGroupOrAggregate({
      method: 'bots.memory.teamRead',
      groupMemberBotIds: ['bot_pub', 'bot_priv'],
      payload: 12345,
    });
    assert.equal(teamReadBadShape.allowed, false);
    assert.equal(teamReadBadShape.code, EXCLUDED_LOCAL_ONLY_CODE);
  });
});
