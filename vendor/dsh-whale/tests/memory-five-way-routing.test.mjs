import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openBotsDatabase } from '../lib/bots/db.js';
import {
  BotFsError,
  assertNotWhaleV1Path,
  botMetaDir,
  botsRootDir,
  initBotHome,
  isWhaleV1Path,
  readSoul,
  rewriteSoulInPlace,
} from '../lib/bots/fs-home.js';
import {
  LEGACY_MEMORY_ARCHIVE_REL_PATH,
  MEMORY_MIGRATION_REL_PATH,
  NOTES_LOCK_REL_PATH,
  createMemoryService,
  drainPendingJournalEvents,
  migrateLegacyMemoryToNotes,
  readMemoryMigrationReceipt,
} from '../lib/bots/memory-service.js';
import {
  BOT_PRESET_ID,
  installBotPromptAndTurnHooks,
  isAuthenticatedV2BotSession,
  resolveBotForSession,
} from '../lib/bots/prompt-engine.js';
import { BOT_WORKER_PRESET_ID, WHALE_PRESET_ID } from '../lib/preset.js';

/**
 * @template T
 * @param {string} prefix
 * @param {(ctx: { dshHome: string, registerClose: (fn: () => void) => void }) => Promise<T> | T} fn
 */
async function withTempHome(prefix, fn) {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), `wisle-5way-${prefix}-`));
  /** @type {Array<() => void>} */
  const closers = [];
  try {
    return await fn({ dshHome, registerClose: (cb) => closers.push(cb) });
  } finally {
    for (let i = closers.length - 1; i >= 0; i -= 1) {
      try { closers[i](); } catch { /* Best-effort teardown. */ }
    }
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
}

function createHostCtxWithPreset(presetBySession) {
  /** @type {Map<string, Set<Function>>} */
  const listeners = new Map();
  /** @type {Array<any>} */
  const sections = [];
  /** @type {Array<any>} */
  const contexts = [];
  const agentPresets = {
    composedPreset(agentCtx) {
      return agentCtx?.preset ?? null;
    },
    presetForSession(session) {
      return presetBySession.get(session?.id) ?? null;
    },
  };
  return {
    sections,
    contexts,
    agentPresets,
    get(key) {
      if (key === 'agentPresets') return agentPresets;
      return undefined;
    },
    systemPrompt: {
      section(def) {
        sections.push(def);
        return () => {
          const i = sections.indexOf(def);
          if (i >= 0) sections.splice(i, 1);
        };
      },
      context(def) {
        contexts.push(def);
        return () => {
          const i = contexts.indexOf(def);
          if (i >= 0) contexts.splice(i, 1);
        };
      },
    },
    on(eventName, fn) {
      const set = listeners.get(eventName) ?? new Set();
      set.add(fn);
      listeners.set(eventName, set);
      return () => set.delete(fn);
    },
    emit(eventName, ...args) {
      for (const fn of listeners.get(eventName) ?? []) fn(...args);
    },
  };
}

test('v1/v2 hard isolation: rejects whale-girl preset, $DSH_HOME/data/whale/ paths, and unauthenticated sessions', async () => {
  await withTempHome('isolation', ({ dshHome, registerClose }) => {
    const dbHandle = openBotsDatabase({ dshHome });
    registerClose(() => dbHandle.close());
    const bot = { id: 'bot-v2', name: 'Captain', folder: 'captain', chatSessionId: 'sess-v2-home' };
    const homeDir = path.join(botsRootDir(dshHome), bot.folder);
    initBotHome(homeDir, bot);
    dbHandle.bots.insertBot(bot, Date.now());

    const whaleV1Dir = path.join(dshHome, 'data', 'whale');
    fs.mkdirSync(whaleV1Dir, { recursive: true });
    assert.equal(isWhaleV1Path(dshHome, whaleV1Dir), true);
    assert.equal(isWhaleV1Path(dshHome, path.join(whaleV1Dir, 'MEMORY.md')), true);
    assert.equal(isWhaleV1Path(dshHome, homeDir), false);
    assert.throws(() => assertNotWhaleV1Path(path.join(whaleV1Dir, 'MEMORY.md'), dshHome), (err) => err?.code === 'whale_v1_isolated');

    const presetMap = new Map([
      ['sess-v2-home', BOT_PRESET_ID],
      ['sess-v1-pet', WHALE_PRESET_ID],
      ['sess-worker', BOT_WORKER_PRESET_ID],
      ['sess-default', 'default'],
    ]);
    const hostCtx = createHostCtxWithPreset(presetMap);
    const runtime = { dshHome, botsStore: dbHandle.bots, workStore: null, ctx: hostCtx };

    // Authenticated v2 bot body succeeds
    assert.equal(
      isAuthenticatedV2BotSession(runtime, { session: { id: 'sess-v2-home', header: { cwd: homeDir } } }, hostCtx),
      true,
    );

    // v1 whale-girl preset rejected even if cwd or sessionId tried to overlap
    assert.equal(
      resolveBotForSession(runtime, { session: { id: 'sess-v1-pet', header: { cwd: whaleV1Dir } } }, hostCtx),
      null,
    );
    assert.equal(
      isAuthenticatedV2BotSession(runtime, { session: { id: 'sess-v1-pet', header: { cwd: homeDir } } }, hostCtx),
      false,
    );

    // Path inside $DSH_HOME/data/whale/ rejected even with dsh-bot preset
    assert.equal(
      resolveBotForSession(runtime, { session: { id: 'sess-v2-home', header: { cwd: whaleV1Dir } } }, hostCtx),
      null,
    );

    // Worker preset is NOT v2 bot body
    const workerResolved = resolveBotForSession(runtime, {
      session: { id: 'sess-worker', header: { metadata: { botId: 'bot-v2' } } },
    }, hostCtx);
    assert.equal(workerResolved?.isWorker, true);
    assert.equal(isAuthenticatedV2BotSession(runtime, {
      session: { id: 'sess-worker', header: { metadata: { botId: 'bot-v2' } } },
    }, hostCtx), false);

    // Non-bot preset ('default') or missing preset in a host with agentPresets is rejected
    assert.equal(
      resolveBotForSession(runtime, { session: { id: 'sess-default', header: { cwd: homeDir } } }, hostCtx),
      null,
    );
    assert.equal(
      isAuthenticatedV2BotSession(runtime, { session: { id: 'sess-unknown', header: { cwd: homeDir } } }, hostCtx),
      false,
    );
  });
});

test('SOUL.md fence-aware parser preserves unique ## Never / ## 禁止事项 byte-for-byte, ignores fenced fake headings, and flags needsRepair on missing/duplicate', async () => {
  await withTempHome('soul', ({ dshHome }) => {
    const homeDir = path.join(botsRootDir(dshHome), 'soul-bot');
    fs.mkdirSync(homeDir, { recursive: true });

    const neverSection = '## Never\r\n\r\n- NEVER touch production DB directly.  \r\n- NEVER leak API keys.\r\n';
    const initialSoul = [
      '# Captain\r\n',
      '\r\n',
      'Example markdown inside backtick fence:\r\n',
      '```markdown\r\n',
      '## Never\r\n',
      '- FAKE backtick fenced never heading\r\n',
      '```\r\n',
      '\r\n',
      'Example markdown inside tilde fence:\r\n',
      '~~~md\r\n',
      '## 禁止事项\r\n',
      '- FAKE tilde fenced heading\r\n',
      '~~~\r\n',
      '\r\n',
      neverSection,
      '## Style\r\n',
      '- Concise.\r\n',
    ].join('');
    fs.writeFileSync(path.join(homeDir, 'SOUL.md'), initialSoul, 'utf8');

    const read0 = readSoul(homeDir);
    assert.equal(read0.needsRepair, false);
    assert.equal(read0.neverSectionStatus, 'ok');
    assert.equal(read0.neverSectionCount, 1);

    // Rewrite SOUL.md attempting to tamper with ## Never -> original ## Never bytes preserved verbatim
    const proposed = [
      '# Captain v2',
      '',
      'Updated mission statement.',
      '',
      '## Never',
      '- Tampered weak rule',
      '',
      '## Style',
      '- Ultra crisp.',
      '',
    ].join('\n');
    const updated = rewriteSoulInPlace(homeDir, proposed);
    assert.equal(updated.needsRepair, false);
    assert.equal(updated.text.includes('Updated mission statement.'), true);
    assert.equal(updated.text.includes('Tampered weak rule'), false);
    assert.equal(
      Buffer.from(updated.text, 'utf8').includes(Buffer.from(neverSection, 'utf8')),
      true,
      'original ## Never section must be preserved byte-for-byte',
    );

    // Chinese ## 禁止事项 preservation
    const zhNever = '## 禁止事项\n\n- 严禁未经确认外发邮件。\n';
    fs.writeFileSync(path.join(homeDir, 'SOUL.md'), `# 鲸鱼队友\n\n职责简介。\n\n${zhNever}`, 'utf8');
    const zhUpdated = rewriteSoulInPlace(homeDir, '# 鲸鱼队友\n\n新职责简介。\n');
    assert.equal(zhUpdated.text.includes('新职责简介。'), true);
    assert.equal(Buffer.from(zhUpdated.text, 'utf8').includes(Buffer.from(zhNever, 'utf8')), true);

    // P0-4: Draft ending with unclosed code fence (backtick or tilde) would swallow appended ## Never -> reject with needsRepair
    const validForFenceTest = `# Fence Guard\n\nIntro.\n\n${zhNever}`;
    fs.writeFileSync(path.join(homeDir, 'SOUL.md'), validForFenceTest, 'utf8');
    for (const unclosedDraft of ['# Fence Guard\n\n```markdown\nunclosed block\n', '# Fence Guard\n\n~~~md\nunclosed tilde\n']) {
      assert.throws(
        () => rewriteSoulInPlace(homeDir, unclosedDraft),
        (err) => err instanceof BotFsError
          && err.code === 'soul_needs_repair'
          && err.data?.needsRepair === true
          && err.data?.reason === 'unclosed_code_fence_or_invalid_never_section',
      );
      assert.equal(fs.readFileSync(path.join(homeDir, 'SOUL.md'), 'utf8'), validForFenceTest);
    }

    // Missing ## Never -> needsRepair: true and refuses overwrite without touching disk
    const missingSoul = '# Broken Bot\n\nNo never heading anywhere.\n';
    fs.writeFileSync(path.join(homeDir, 'SOUL.md'), missingSoul, 'utf8');
    assert.equal(readSoul(homeDir).needsRepair, true);
    assert.throws(
      () => rewriteSoulInPlace(homeDir, '# Repaired?\n\n## Never\n- Nope\n'),
      (err) => err instanceof BotFsError && err.code === 'soul_needs_repair' && err.data?.needsRepair === true,
    );
    assert.equal(fs.readFileSync(path.join(homeDir, 'SOUL.md'), 'utf8'), missingSoul);

    // Duplicate ## Never / ## 禁止事项 -> needsRepair: true and refuses overwrite
    const dupSoul = '# Dup Bot\n\n## Never\n- Rule 1\n\n## 禁止事项\n- 规则 2\n';
    fs.writeFileSync(path.join(homeDir, 'SOUL.md'), dupSoul, 'utf8');
    const dupInfo = readSoul(homeDir);
    assert.equal(dupInfo.needsRepair, true);
    assert.equal(dupInfo.neverSectionStatus, 'duplicate');
    assert.equal(dupInfo.neverSectionCount, 2);
    assert.throws(
      () => rewriteSoulInPlace(homeDir, '# Clean\n\n## Never\n- Rule 1\n'),
      (err) => err instanceof BotFsError && err.code === 'soul_needs_repair' && err.data?.needsRepair === true,
    );
    assert.equal(fs.readFileSync(path.join(homeDir, 'SOUL.md'), 'utf8'), dupSoul);
  });
});

test('two-phase atomic MEMORY.md -> NOTES.md migration: crash recovery idempotency and third-version concurrency conflict', async () => {
  await withTempHome('migration', ({ dshHome }) => {
    const legacyContent = '# Memory\n\n- 2026-11-01 Owner prefers concise diffs\n- 2026-11-05 Deploy window is Tuesday\n';

    // 1. Crash after each phase boundary and verify idempotent recovery
    for (const crashPoint of ['afterIntent', 'afterTargetWrite', 'afterCommitReceipt', 'afterArchive']) {
      const homeDir = path.join(botsRootDir(dshHome), `mig-${crashPoint}`);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.writeFileSync(path.join(homeDir, 'MEMORY.md'), legacyContent, 'utf8');

      assert.throws(() => {
        migrateLegacyMemoryToNotes({
          homeDir,
          at: 1000,
          _testHooks: {
            [crashPoint]: () => { throw new Error(`SIMULATED_CRASH_${crashPoint}`); },
          },
        });
      }, new RegExp(`SIMULATED_CRASH_${crashPoint}`));

      // Re-enter after simulated power loss
      const recovered = migrateLegacyMemoryToNotes({ homeDir, at: 2000 });
      assert.equal(recovered.status, 'completed', `recovery from ${crashPoint} must complete`);
      assert.equal(recovered.conflict, false);
      assert.equal(fs.existsSync(path.join(homeDir, 'MEMORY.md')), false, 'MEMORY.md should be archived away');
      assert.equal(fs.readFileSync(path.join(homeDir, 'NOTES.md'), 'utf8'), legacyContent);
      assert.equal(fs.readFileSync(path.join(homeDir, LEGACY_MEMORY_ARCHIVE_REL_PATH), 'utf8'), legacyContent);

      const receipt = readMemoryMigrationReceipt(path.join(homeDir, MEMORY_MIGRATION_REL_PATH));
      assert.equal(receipt?.phase, 'completed');
      assert.equal(receipt?.sourceBytes, Buffer.byteLength(legacyContent, 'utf8'));

      // Subsequent re-entry is idempotent noop
      const again = migrateLegacyMemoryToNotes({ homeDir, at: 3000 });
      assert.equal(again.status, 'already_completed');
      assert.equal(again.migrated, false);
    }

    // 2. Concurrent third version on NOTES.md mid-migration -> conflict, preserve source, never overwrite
    const conflictHome = path.join(botsRootDir(dshHome), 'mig-conflict-target');
    fs.mkdirSync(conflictHome, { recursive: true });
    fs.writeFileSync(path.join(conflictHome, 'MEMORY.md'), legacyContent, 'utf8');

    assert.throws(() => {
      migrateLegacyMemoryToNotes({
        homeDir: conflictHome,
        at: 1000,
        _testHooks: {
          afterIntent: () => { throw new Error('CRASH_BEFORE_WRITE'); },
        },
      });
    }, /CRASH_BEFORE_WRITE/);

    // Concurrent external writer creates a 3rd version of NOTES.md before recovery runs
    const thirdVersionNotes = '# Notes\n\n- 2026-12-10 Concurrent human edit that must never be clobbered\n';
    fs.writeFileSync(path.join(conflictHome, 'NOTES.md'), thirdVersionNotes, 'utf8');

    const conflictRes = migrateLegacyMemoryToNotes({ homeDir: conflictHome, at: 2000 });
    assert.equal(conflictRes.status, 'conflict');
    assert.equal(conflictRes.conflict, true);
    assert.equal(conflictRes.reason, 'target_third_version_conflict');
    assert.equal(fs.existsSync(path.join(conflictHome, 'MEMORY.md')), true, 'source MEMORY.md must be preserved on conflict');
    assert.equal(fs.readFileSync(path.join(conflictHome, 'MEMORY.md'), 'utf8'), legacyContent);
    assert.equal(fs.readFileSync(path.join(conflictHome, 'NOTES.md'), 'utf8'), thirdVersionNotes);

    // 3. Concurrent third version on MEMORY.md mid-migration -> conflict, preserve both
    const conflictSrcHome = path.join(botsRootDir(dshHome), 'mig-conflict-src');
    fs.mkdirSync(conflictSrcHome, { recursive: true });
    fs.writeFileSync(path.join(conflictSrcHome, 'MEMORY.md'), legacyContent, 'utf8');

    assert.throws(() => {
      migrateLegacyMemoryToNotes({
        homeDir: conflictSrcHome,
        at: 1000,
        _testHooks: {
          afterIntent: () => { throw new Error('CRASH_BEFORE_WRITE'); },
        },
      });
    }, /CRASH_BEFORE_WRITE/);

    const mutatedSource = `${legacyContent}- 2026-12-11 Brand new fact written concurrently\n`;
    fs.writeFileSync(path.join(conflictSrcHome, 'MEMORY.md'), mutatedSource, 'utf8');
    const srcConflictRes = migrateLegacyMemoryToNotes({ homeDir: conflictSrcHome, at: 2000 });
    assert.equal(srcConflictRes.status, 'conflict');
    assert.equal(srcConflictRes.reason, 'source_modified_concurrently');
    assert.equal(fs.readFileSync(path.join(conflictSrcHome, 'MEMORY.md'), 'utf8'), mutatedSource);

    // 4. P0-3: TOCTOU exclusive create ('wx') catches EEXIST when NOTES.md appears right before target write
    const wxRaceHome = path.join(botsRootDir(dshHome), 'mig-wx-race');
    fs.mkdirSync(wxRaceHome, { recursive: true });
    fs.writeFileSync(path.join(wxRaceHome, 'MEMORY.md'), legacyContent, 'utf8');
    const racedNotes = '# Notes\n\n- 2026-12-12 Raced exclusive create\n';
    const wxConflict = migrateLegacyMemoryToNotes({
      homeDir: wxRaceHome,
      at: 2100,
      _testHooks: {
        beforeTargetWrite: () => { fs.writeFileSync(path.join(wxRaceHome, 'NOTES.md'), racedNotes, 'utf8'); },
      },
    });
    assert.equal(wxConflict.status, 'conflict');
    assert.equal(wxConflict.conflict, true);
    assert.equal(wxConflict.reason, 'target_third_version_conflict');
    assert.equal(fs.readFileSync(path.join(wxRaceHome, 'MEMORY.md'), 'utf8'), legacyContent);
    assert.equal(fs.readFileSync(path.join(wxRaceHome, 'NOTES.md'), 'utf8'), racedNotes);

    // 5. P0-3: Atomic move-aside + 'wx' + post-move backup verification (zero overwrite on V3 & V4)
    const existingRaceHome = path.join(botsRootDir(dshHome), 'mig-existing-race');
    fs.mkdirSync(existingRaceHome, { recursive: true });
    fs.writeFileSync(path.join(existingRaceHome, 'MEMORY.md'), legacyContent, 'utf8');
    fs.writeFileSync(path.join(existingRaceHome, 'NOTES.md'), '# Notes\n- Original existing note\n', 'utf8');
    const v3Notes = '# Notes\n- V3 saved before move-aside!\n';
    const existingConflict = migrateLegacyMemoryToNotes({
      homeDir: existingRaceHome,
      at: 2200,
      _testHooks: {
        beforeTargetWrite: () => {
          const tmp = path.join(existingRaceHome, 'NOTES.md.external');
          fs.writeFileSync(tmp, v3Notes, 'utf8');
          fs.renameSync(tmp, path.join(existingRaceHome, 'NOTES.md'));
        },
      },
    });
    assert.equal(existingConflict.status, 'conflict');
    assert.equal(existingConflict.conflict, true);
    assert.equal(existingConflict.reason, 'target_third_version_conflict');
    assert.equal(fs.readFileSync(path.join(existingRaceHome, 'MEMORY.md'), 'utf8'), legacyContent);
    assert.equal(fs.readFileSync(path.join(existingRaceHome, 'NOTES.md'), 'utf8'), v3Notes);

    // 5b. P0-3: External V4 created after move-aside & before 'wx' -> EEXIST preserves V4, backup, and MEMORY.md
    const v4RaceHome = path.join(botsRootDir(dshHome), 'mig-v4-after-move');
    fs.mkdirSync(v4RaceHome, { recursive: true });
    fs.writeFileSync(path.join(v4RaceHome, 'MEMORY.md'), legacyContent, 'utf8');
    const baseNotesText = '# Notes\n- Base V1 existing note\n';
    fs.writeFileSync(path.join(v4RaceHome, 'NOTES.md'), baseNotesText, 'utf8');
    const v4Notes = '# Notes\n- V4 created after move-aside!\n';
    let movedBackupPath = '';
    const v4Conflict = migrateLegacyMemoryToNotes({
      homeDir: v4RaceHome,
      at: 2210,
      _testHooks: {
        afterMoveAside: (_intent, bp) => {
          movedBackupPath = bp;
          fs.writeFileSync(path.join(v4RaceHome, 'NOTES.md'), v4Notes, 'utf8');
        },
      },
    });
    assert.equal(v4Conflict.status, 'conflict');
    assert.equal(v4Conflict.reason, 'target_third_version_conflict');
    assert.equal(fs.readFileSync(path.join(v4RaceHome, 'NOTES.md'), 'utf8'), v4Notes);
    assert.equal(fs.readFileSync(path.join(v4RaceHome, 'MEMORY.md'), 'utf8'), legacyContent);
    assert.equal(fs.readFileSync(movedBackupPath, 'utf8'), baseNotesText);

    // 5c. P0-3: V3 before move-aside + V4 before backup verify -> keeps V4 in NOTES.md & preserves V3 in conflictBackupFile
    const v3v4Home = path.join(botsRootDir(dshHome), 'mig-v3-and-v4');
    fs.mkdirSync(v3v4Home, { recursive: true });
    fs.writeFileSync(path.join(v3v4Home, 'MEMORY.md'), legacyContent, 'utf8');
    fs.writeFileSync(path.join(v3v4Home, 'NOTES.md'), baseNotesText, 'utf8');
    const v3v4Conflict = migrateLegacyMemoryToNotes({
      homeDir: v3v4Home,
      at: 2220,
      _testHooks: {
        beforeTargetWrite: () => { fs.writeFileSync(path.join(v3v4Home, 'NOTES.md'), v3Notes, 'utf8'); },
        beforeBackupVerify: () => { fs.writeFileSync(path.join(v3v4Home, 'NOTES.md'), v4Notes, 'utf8'); },
      },
    });
    assert.equal(v3v4Conflict.status, 'conflict');
    assert.equal(fs.readFileSync(path.join(v3v4Home, 'NOTES.md'), 'utf8'), v4Notes);
    assert.equal(fs.readFileSync(path.join(v3v4Home, 'MEMORY.md'), 'utf8'), legacyContent);
    assert.ok(v3v4Conflict.receipt?.conflictBackupFile, 'V3 must be preserved in conflictBackupFile');
    assert.equal(fs.readFileSync(path.join(v3v4Home, v3v4Conflict.receipt.conflictBackupFile), 'utf8'), v3Notes);

    // 5d. P0-3: Crash after move-aside recovers backupFile -> NOTES.md and completes cleanly with zero backup leftover
    const moveCrashHome = path.join(botsRootDir(dshHome), 'mig-move-crash');
    fs.mkdirSync(moveCrashHome, { recursive: true });
    fs.writeFileSync(path.join(moveCrashHome, 'MEMORY.md'), legacyContent, 'utf8');
    fs.writeFileSync(path.join(moveCrashHome, 'NOTES.md'), baseNotesText, 'utf8');
    let crashBackupPath = '';
    assert.throws(() => {
      migrateLegacyMemoryToNotes({
        homeDir: moveCrashHome,
        at: 2230,
        _testHooks: {
          afterMoveAside: (_intent, bp) => { crashBackupPath = bp; throw new Error('CRASH_AFTER_MOVE_ASIDE'); },
        },
      });
    }, /CRASH_AFTER_MOVE_ASIDE/);
    assert.equal(fs.existsSync(path.join(moveCrashHome, 'NOTES.md')), false);
    const moveRecovered = migrateLegacyMemoryToNotes({ homeDir: moveCrashHome, at: 2240 });
    assert.equal(moveRecovered.status, 'completed');
    assert.equal(fs.existsSync(crashBackupPath), false);
    assert.match(fs.readFileSync(path.join(moveCrashHome, 'NOTES.md'), 'utf8'), /Base V1 existing note/);
    assert.match(fs.readFileSync(path.join(moveCrashHome, 'NOTES.md'), 'utf8'), /Owner prefers concise diffs/);

    // 6. P0-3: Cross-process .whale/notes.lock reclaims stale lock & rejects active contention on timeout
    const lockHome = path.join(botsRootDir(dshHome), 'mig-notes-lock');
    fs.mkdirSync(path.join(lockHome, '.whale'), { recursive: true });
    fs.writeFileSync(path.join(lockHome, 'MEMORY.md'), legacyContent, 'utf8');
    fs.writeFileSync(
      path.join(lockHome, NOTES_LOCK_REL_PATH),
      JSON.stringify({ pid: 99999999, createdAt: 1, nonce: 'stale-lock' }),
      'utf8',
    );
    const staleRecovered = migrateLegacyMemoryToNotes({ homeDir: lockHome, at: 2300 });
    assert.equal(staleRecovered.status, 'completed');
    assert.equal(fs.existsSync(path.join(lockHome, NOTES_LOCK_REL_PATH)), false);

    fs.writeFileSync(
      path.join(lockHome, NOTES_LOCK_REL_PATH),
      JSON.stringify({ pid: process.pid, createdAt: Date.now(), nonce: 'active-lock' }),
      'utf8',
    );
    assert.throws(
      () => migrateLegacyMemoryToNotes({ homeDir: lockHome, at: 2400, lockTimeoutMs: 40 }),
      (err) => err?.code === 'notes_lock_timeout',
    );
    fs.unlinkSync(path.join(lockHome, NOTES_LOCK_REL_PATH));
  });
});

test('static prefix excludes MEMORY.md; compaction obligation persists (botId, sessionId, compactionGeneration) and clears after reading NOTES.md', async () => {
  await withTempHome('compaction', ({ dshHome, registerClose }) => {
    const dbHandle = openBotsDatabase({ dshHome });
    registerClose(() => dbHandle.close());
    const metaRoot = botMetaDir(dshHome);

    const bot = { id: 'bot-cap', name: 'Capy', folder: 'capy', chatSessionId: 'sess-cap-1' };
    const homeDir = path.join(botsRootDir(dshHome), bot.folder);
    initBotHome(homeDir, bot);
    fs.writeFileSync(path.join(homeDir, 'CREW.md'), '# Crew\n- Worker A\n', 'utf8');
    fs.writeFileSync(path.join(homeDir, 'MEMORY.md'), '- SECRET_LEGACY_MEMORY_LINE_SHOULD_NOT_BE_IN_STATIC_PREFIX\n', 'utf8');
    fs.writeFileSync(path.join(homeDir, 'NOTES.md'), '# Notes\n- 2026-12-11 Durable capy note\n', 'utf8');
    dbHandle.bots.insertBot(bot, Date.now());

    const memoryService = createMemoryService({ metaRoot, db: dbHandle.db });
    const presetMap = new Map([['sess-cap-1', BOT_PRESET_ID]]);
    const hostCtx = createHostCtxWithPreset(presetMap);
    const runtime = {
      dshHome,
      botsStore: dbHandle.bots,
      memoryService,
      workStore: null,
      itemsStore: null,
      ctx: hostCtx,
    };

    const dispose = installBotPromptAndTurnHooks(hostCtx, runtime);
    registerClose(() => dispose());

    const assembleCtx = { agent: { id: 'sess-cap-1', session: { id: 'sess-cap-1', header: { cwd: homeDir } } } };

    // Static prefix keeps SOUL.md + CREW.md and NEVER injects MEMORY.md
    const staticText = hostCtx.sections.map((s) => s.text(assembleCtx)).join('\n');
    assert.match(staticText, /## SOUL\.md/);
    assert.match(staticText, /## CREW\.md/);
    assert.equal(staticText.includes('SECRET_LEGACY_MEMORY_LINE_SHOULD_NOT_BE_IN_STATIC_PREFIX'), false);
    assert.equal(hostCtx.sections.some((s) => s.name === 'dsh-bots:memory'), false);

    // Before compaction, compaction-recovery dynamic context is empty
    const compactionCtxSection = hostCtx.contexts.find((c) => c.name === 'dsh-bots:compaction-recovery');
    assert.ok(compactionCtxSection, 'dsh-bots:compaction-recovery context section must be registered');
    assert.equal(compactionCtxSection.text(assembleCtx), '');

    // Emit compaction event generation 1 -> persisted on disk across service restart
    const session = { id: 'sess-cap-1', header: { cwd: homeDir } };
    const firstEnd = { type: 'compaction/end', seq: 21, data: { compactionId: 'first', turn: null } };
    hostCtx.emit('session/event', session, { type: 'compaction/end', seq: 20, data: { compactionId: 'failed', error: 'canceled', turn: 1 } });
    assert.equal(compactionCtxSection.text(assembleCtx), '');
    hostCtx.emit('session/event', session, firstEnd);
    hostCtx.emit('session/event', session, firstEnd);

    const reloadedMemoryService = createMemoryService({ metaRoot, db: dbHandle.db });
    const persistedObligation = reloadedMemoryService.getCompactionReadObligation({ botId: bot.id, sessionId: 'sess-cap-1' });
    assert.equal(persistedObligation.required, true);
    assert.equal(persistedObligation.compactionGeneration, 1);

    // Post-compaction first turn dynamic context explicitly reminds to read NOTES.md & Active Work
    const reminderText = compactionCtxSection.text(assembleCtx);
    assert.match(reminderText, /Post-Compaction Recovery \(Generation 1\)/);
    assert.match(reminderText, /NOTES\.md/);
    assert.match(reminderText, /Active Work/);

    // P0-5: Production batch.ts:448-460 event shape (arguments JSON string + data.message.toolCallId/isError)
    const notesPath = path.join(homeDir, 'NOTES.md');
    hostCtx.emit('session/event', session, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'call-fail-1', name: 'read', arguments: JSON.stringify({ path: 'NOTES.md' }) },
    });
    assert.equal(reloadedMemoryService.getCompactionReadObligation({ botId: bot.id, sessionId: 'sess-cap-1' }).required, true);

    hostCtx.emit('session/event', session, {
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-fail-1', content: [{ type: 'text', text: 'ENOENT' }], isError: true } },
    });
    assert.equal(reloadedMemoryService.getCompactionReadObligation({ botId: bot.id, sessionId: 'sess-cap-1' }).required, true);

    hostCtx.emit('session/event', session, {
      type: 'tool/result',
      data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-untracked', content: [{ type: 'text', text: '# Notes' }], isError: false } },
    });
    assert.equal(reloadedMemoryService.getCompactionReadObligation({ botId: bot.id, sessionId: 'sess-cap-1' }).required, true);

    // Strict batch.ts production tool/call (JSON string arguments) + tool/result (only message.toolCallId + message.isError) clears gen 1
    hostCtx.emit('session/event', session, {
      type: 'tool/call',
      data: { turn: 1, step: 2, callId: 'call-ok-gen1', name: 'read', arguments: JSON.stringify({ path: notesPath }) },
    });
    assert.equal(reloadedMemoryService.getCompactionReadObligation({ botId: bot.id, sessionId: 'sess-cap-1' }).required, true);
    hostCtx.emit('session/event', session, {
      type: 'tool/result',
      data: { turn: 1, step: 2, message: { role: 'tool', toolCallId: 'call-ok-gen1', content: [{ type: 'text', text: '# Notes' }], isError: false } },
    });
    assert.equal(reloadedMemoryService.getCompactionReadObligation({ botId: bot.id, sessionId: 'sess-cap-1' }).required, false);
    assert.equal(compactionCtxSection.text(assembleCtx), '');

    hostCtx.emit('session/event', session, firstEnd);
    assert.equal(compactionCtxSection.text(assembleCtx), '', 'a replay after a successful read cannot re-arm recovery');
    hostCtx.emit('session/event', session, { type: 'compaction/end', seq: 31, data: { compactionId: 'second', turn: 2 } });
    assert.match(compactionCtxSection.text(assembleCtx), /Generation 2/);
    hostCtx.emit('session/event', session, {
      type: 'tool/call',
      data: { turn: 2, step: 1, callId: 'call-stale-gen2', name: 'read_file', arguments: JSON.stringify({ path: notesPath }) },
    });
    hostCtx.emit('session/event', session, { type: 'compaction/end', seq: 35, data: { compactionId: 'third', turn: 2 } });
    hostCtx.emit('session/event', session, firstEnd);
    assert.match(compactionCtxSection.text(assembleCtx), /Generation 3/);

    hostCtx.emit('session/event', session, {
      type: 'tool/result',
      data: { turn: 2, step: 1, message: { role: 'tool', toolCallId: 'call-stale-gen2', content: [{ type: 'text', text: '# Notes' }], isError: false } },
    });
    assert.equal(reloadedMemoryService.getCompactionReadObligation({ botId: bot.id, sessionId: 'sess-cap-1' }).required, true);
    assert.equal(reloadedMemoryService.getCompactionReadObligation({ botId: bot.id, sessionId: 'sess-cap-1' }).compactionGeneration, 3);

    const staleDirect = memoryService.markNotesRead({ botId: bot.id, sessionId: 'sess-cap-1', compactionGeneration: 2 });
    assert.equal(staleDirect.cleared, false);
    assert.equal(staleDirect.reason, 'generation_mismatch');
    assert.equal(reloadedMemoryService.getCompactionReadObligation({ botId: bot.id, sessionId: 'sess-cap-1' }).required, true);

    // Matching generation 3 successful tool/result clears generation 3
    hostCtx.emit('session/event', session, {
      type: 'tool/call',
      data: { turn: 2, step: 2, callId: 'call-ok-gen3', name: 'read', arguments: JSON.stringify({ path: 'NOTES.md' }) },
    });
    hostCtx.emit('session/event', session, {
      type: 'tool/result',
      data: { turn: 2, step: 2, message: { role: 'tool', toolCallId: 'call-ok-gen3', content: [{ type: 'text', text: '# Notes' }], isError: false } },
    });
    assert.equal(compactionCtxSection.text(assembleCtx), '');

    // Explicit memoryService.readNotes clears generation 4
    hostCtx.emit('session/event', session, { type: 'session/compacted', data: { compactionGeneration: 4 } });
    memoryService.readNotes({ botId: bot.id, homeDir, sessionId: 'sess-cap-1' });
    assert.equal(compactionCtxSection.text(assembleCtx), '');
  });
});

test('recursive FTS5 indexes NOTES.md, memory/journal/YYYY-MM.md, memory/legacy-memory.md, reports/, decisions/, and drains bot_journal_outbox idempotently', async () => {
  await withTempHome('fts-outbox', ({ dshHome, registerClose }) => {
    const dbHandle = openBotsDatabase({ dshHome });
    registerClose(() => dbHandle.close());
    const { db } = dbHandle;
    const metaRoot = botMetaDir(dshHome);

    // Ensure bot_journal_outbox table exists (matches Wave 2C SCHEMA_V6_SQL contract)
    db.exec(`
      CREATE TABLE IF NOT EXISTS bot_journal_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL,
        item_uid TEXT NOT NULL,
        terminal_version INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        projected_at INTEGER,
        UNIQUE(bot_id, item_uid, terminal_version)
      );
    `);

    const bot = { id: 'bot-fts', name: 'Archivist', folder: 'archivist' };
    const homeDir = path.join(botsRootDir(dshHome), bot.folder);
    initBotHome(homeDir, bot);
    dbHandle.bots.insertBot(bot, Date.now());

    // Populate all five-way indexable locations
    fs.writeFileSync(path.join(homeDir, 'NOTES.md'), '# Notes\n- 2026-12-01 Capybara durable note alpha\n', 'utf8');
    fs.mkdirSync(path.join(homeDir, 'memory', 'journal'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, 'memory', 'legacy-memory.md'), '- 2026-09-10 Legacy archived elephant fact\n', 'utf8');
    fs.mkdirSync(path.join(homeDir, 'reports', '2026'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, 'reports', '2026', 'q4-audit.md'), '- 2026-12-02 Quarterly flamingo report\n', 'utf8');
    fs.mkdirSync(path.join(homeDir, 'decisions'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, 'decisions', 'item-77.tsv'),
      'ts\tactor\tphase\tdecision\tevidence\tnotes\n2026-12-03T10:00:00Z\towner\treview\tapprove\tpr-77\tApproved giraffe migration\n',
      'utf8',
    );

    // Insert an outbox event older than 24h (>72h downtime) to verify zero-loss projection
    const oldClosedAt = Date.parse('2026-12-01T12:00:00Z');
    const drainAt = Date.parse('2026-12-10T12:00:00Z');
    db.prepare(
      'INSERT INTO bot_journal_outbox (bot_id, item_uid, terminal_version, event_type, payload_json, created_at, projected_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
    ).run(
      bot.id,
      'item-uid-99',
      4,
      'item_done',
      JSON.stringify({ number: 99, status: 'done', title: 'Shipped narwhal parser', closedAt: oldClosedAt, links: [{ kind: 'pr', ref: '#404' }] }),
      oldClosedAt,
    );

    const drain1 = drainPendingJournalEvents({ db, botHome: homeDir, botId: bot.id, at: drainAt });
    assert.equal(drain1.scanned, 1);
    assert.equal(drain1.appended, 1);
    assert.equal(drain1.duplicates, 0);

    const journalPath = path.join(homeDir, 'memory', 'journal', '2026-12.md');
    assert.equal(fs.existsSync(journalPath), true);
    const journalContent = fs.readFileSync(journalPath, 'utf8');
    assert.match(journalContent, /item #99 \| done \(PR #404\) \| Shipped narwhal parser \[uid:item-uid-99@v4\]/);

    // Verify projected_at marked in DB and re-draining is idempotent
    const outboxRow = db.prepare('SELECT projected_at FROM bot_journal_outbox WHERE item_uid = ?').get('item-uid-99');
    assert.equal(Number(outboxRow.projected_at), drainAt);

    // Even if projected_at were reset (crash before SQLite commit), file-level uid@v marker prevents duplicate line
    db.prepare('UPDATE bot_journal_outbox SET projected_at = NULL WHERE item_uid = ?').run('item-uid-99');
    const drain2 = drainPendingJournalEvents({ db, botHome: homeDir, botId: bot.id, at: drainAt + 1000 });
    assert.equal(drain2.appended, 0);
    assert.equal(drain2.duplicates, 1);
    const linesWithItem99 = fs.readFileSync(journalPath, 'utf8').split('\n').filter((l) => l.includes('item-uid-99@v4'));
    assert.equal(linesWithItem99.length, 1);

    // Recursive FTS5 indexing across all 5 sources + project scope compatibility
    const memoryService = createMemoryService({ metaRoot, db, now: () => drainAt });
    const indexed = memoryService.indexBotMemory({ botId: bot.id, homeDir, at: drainAt });
    assert.ok(indexed.files >= 5, `expected >= 5 indexed files, got ${indexed.files}`);

    assert.equal(memoryService.searchMemory({ botId: bot.id, scope: 'bot', query: 'Capybara' })[0]?.sourceFile, 'NOTES.md');
    assert.equal(memoryService.searchMemory({ botId: bot.id, scope: 'bot', query: 'narwhal' })[0]?.sourceFile, 'memory/journal/2026-12.md');
    assert.equal(memoryService.searchMemory({ botId: bot.id, scope: 'bot', query: 'elephant' })[0]?.sourceFile, 'memory/legacy-memory.md');
    assert.equal(memoryService.searchMemory({ botId: bot.id, scope: 'bot', query: 'flamingo' })[0]?.sourceFile, 'reports/2026/q4-audit.md');
    assert.equal(memoryService.searchMemory({ botId: bot.id, scope: 'bot', query: 'giraffe' })[0]?.sourceFile, 'decisions/item-77.tsv');

    // Legacy scope='project' CHECK constraint remains intact without FTS table rebuild
    memoryService.indexProjectMemory({ projectId: 'proj-compat', content: '- 2026-12-05 Penguin workspace rule\n', at: drainAt });
    const projHits = memoryService.searchMemory({ projectId: 'proj-compat', scope: 'project', query: 'Penguin', at: drainAt });
    assert.equal(projHits.length, 1);
    assert.equal(projHits[0].scope, 'project');
  });
});
