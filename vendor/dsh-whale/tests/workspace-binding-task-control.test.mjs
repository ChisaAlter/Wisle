import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveBoundWorkspaceContext } from '../lib/bots/service-projects.js';
import { mountBotsLazy } from '../lib/bots/host-mount.js';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('resolveBoundWorkspaceContext follows strict 4-step order and marks needs_rebind without falling back to arbitrary CWD', (t) => {
  const root = makeTempDir(t, 'whale-ws-resolve-');
  const dshHome = path.join(root, 'dsh-home');
  const wsDirA = path.join(root, 'repo-a');
  const wsDirB = path.join(root, 'repo-b');
  const legacyDir = path.join(root, 'legacy-repo');
  const internalDir = path.join(dshHome, 'data', 'bots', 'secret');
  for (const d of [dshHome, wsDirA, wsDirB, legacyDir, internalDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Write legacy project.json for `legacy-only` and colliding `ws-shared`
  const writeLegacy = (id, obj) => {
    const dir = path.join(dshHome, 'projects', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(obj), 'utf8');
  };
  writeLegacy('legacy-only', { title: 'Legacy Repo', canonicalWorkingDirectory: legacyDir, goal: 'Maintain legacy' });
  writeLegacy('ws-collision', { title: 'Legacy Collision', canonicalWorkingDirectory: wsDirB });
  const badLegacyDir = path.join(dshHome, 'projects', 'corrupt-proj');
  fs.mkdirSync(badLegacyDir, { recursive: true });
  fs.writeFileSync(path.join(badLegacyDir, 'project.json'), '{not-json', 'utf8');

  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') {
        return {
          list() {
            return [
              { id: 'ws-1', title: 'Workspace One', path: wsDirA },
              { id: 'ws-collision', title: 'Registry Collision', path: wsDirA },
            ];
          },
        };
      }
      return undefined;
    },
  };
  const runtime = { ctx, dshHome };

  // 1. workspaceRegistry hit
  const r1 = resolveBoundWorkspaceContext(runtime, { projectId: 'ws-1' });
  assert.equal(r1.status, 'bound');
  assert.equal(r1.needsRebind, false);
  assert.equal(r1.source, 'workspaceRegistry');
  assert.equal(r1.path, fs.realpathSync(wsDirA));

  // 2. cloud: workspace
  const r2 = resolveBoundWorkspaceContext(runtime, { projectId: 'cloud:team-env' });
  assert.equal(r2.status, 'bound');
  assert.equal(r2.kind, 'cloud');
  assert.equal(r2.source, 'cloud');

  // 3. Direct validated local directory
  const r3 = resolveBoundWorkspaceContext(runtime, { projectId: wsDirB });
  assert.equal(r3.status, 'bound');
  assert.equal(r3.source, 'local');
  assert.equal(r3.path, fs.realpathSync(wsDirB));

  // 4. Read-only $DSH_HOME/projects/<id>/project.json fallback
  const r4 = resolveBoundWorkspaceContext(runtime, { projectId: 'legacy-only' });
  assert.equal(r4.status, 'bound');
  assert.equal(r4.source, 'legacy_project_json');
  assert.equal(r4.path, fs.realpathSync(legacyDir));
  assert.equal(r4.goal, 'Maintain legacy');

  // Needs rebind cases (NEVER fall back to arbitrary CWD):
  const collision = resolveBoundWorkspaceContext(runtime, { projectId: 'ws-collision' });
  assert.equal(collision.status, 'needs_rebind');
  assert.equal(collision.needsRebind, true);
  assert.equal(collision.rebindReason, 'id_collision');
  assert.equal(collision.path, null);

  const missingPath = resolveBoundWorkspaceContext(runtime, { projectId: path.join(root, 'does-not-exist') });
  assert.equal(missingPath.status, 'needs_rebind');
  assert.equal(missingPath.rebindReason, 'path_missing');
  assert.equal(missingPath.path, null);

  const highRisk = resolveBoundWorkspaceContext(runtime, { projectId: internalDir });
  assert.equal(highRisk.status, 'needs_rebind');
  assert.equal(highRisk.rebindReason, 'high_risk_path');
  assert.equal(highRisk.path, null);

  const corrupt = resolveBoundWorkspaceContext(runtime, { projectId: 'corrupt-proj' });
  assert.equal(corrupt.status, 'needs_rebind');
  assert.equal(corrupt.rebindReason, 'legacy_metadata_corrupt');
  assert.equal(corrupt.path, null);

  const notFound = resolveBoundWorkspaceContext(runtime, { projectId: 'nonexistent-id' });
  assert.equal(notFound.status, 'needs_rebind');
  assert.equal(notFound.rebindReason, 'not_found');
  assert.equal(notFound.path, null);
});

test('host-mount botsTaskControl is zero-cost when bots.db is absent and fails closed when bots.db is corrupted', async (t) => {
  // Case A: bots.db absent -> inspect() returns empty without creating bots.db or loading runtime.js
  const cleanHome = makeTempDir(t, 'whale-tc-clean-');
  const loadedUrls = [];
  const hook = registerHooks({
    load(url, context, nextLoad) {
      loadedUrls.push(url);
      return nextLoad(url, context);
    },
  });
  const disposers = [];
  t.after(() => {
    hook.deregister();
    for (const d of disposers.reverse()) d();
  });

  const provided = new Map();
  const makeCtx = () => {
    const ctx = {
      on: () => () => {},
      provide: (name, svc) => { provided.set(name, svc); },
      webServer: { register: () => () => {} },
      agentPresets: { register: async () => () => {} },
      tools: { guard: () => () => {} },
      skills: { registerProvider: () => () => {} },
      inject: (_deps, fn) => {
        const d = fn(ctx);
        if (typeof d === 'function') disposers.push(d);
      },
      effect: (fn) => {
        const res = fn();
        if (typeof res === 'function') disposers.push(res);
      },
    };
    return ctx;
  };

  const cleanHandle = mountBotsLazy(makeCtx(), { home: cleanHome, allowLegacyMigration: false });
  t.after(() => cleanHandle.close());
  const tcClean = provided.get('botsTaskControl');
  assert.ok(tcClean);
  assert.equal(tcClean.available, true);

  const cleanReport = await tcClean.inspect();
  assert.equal(cleanReport.available, true);
  assert.deepEqual(cleanReport.activeWork, []);
  assert.equal(fs.existsSync(path.join(cleanHome, 'data', 'bots', 'bots.db')), false, 'inspect must NOT create bots.db');
  assert.equal(loadedUrls.some((u) => u.includes('/bots/runtime.js')), false, 'inspect must NOT import runtime.js when idle');

  const resumeIdle = await tcClean.resumeAfterUnlock();
  assert.equal(resumeIdle.ok, true);
  assert.equal(resumeIdle.resumed, false);
  assert.equal(fs.existsSync(path.join(cleanHome, 'data', 'bots', 'bots.db')), false);

  // Case B: bots.db exists on disk but is corrupted -> inspect() fails closed `{ available: false, reason }`
  const corruptHome = makeTempDir(t, 'whale-tc-corrupt-');
  const botsDir = path.join(corruptHome, 'data', 'bots');
  fs.mkdirSync(botsDir, { recursive: true });
  fs.writeFileSync(path.join(botsDir, 'bots.db'), 'NOT_A_VALID_SQLITE_DATABASE_HEADER_BYTES', 'utf8');

  provided.clear();
  const corruptHandle = mountBotsLazy(makeCtx(), { home: corruptHome, allowLegacyMigration: false });
  t.after(() => corruptHandle.close());
  const tcCorrupt = provided.get('botsTaskControl');
  assert.ok(tcCorrupt);

  const corruptReport = await tcCorrupt.inspect();
  assert.equal(corruptReport.available, false);
  assert.ok(typeof corruptReport.reason === 'string' && corruptReport.reason.length > 0);
});
