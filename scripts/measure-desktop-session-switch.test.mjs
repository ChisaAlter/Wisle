import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

import { WAIT_FOR_PAINT_JS } from './measure-desktop-session-switch-diag.mjs';
import { buildSessionEvents } from './measure-desktop-session-switch.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JSONL_DIR = path.join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'session', 'session-persistence-jsonl');
const JSONL_LIB = path.join(JSONL_DIR, 'lib', 'index.js');
const { requirePrerequisite } = createRequire(import.meta.url)('./lib/test-prerequisites.cjs');

function simulatePaint() {
  const frames = [];
  const timers = new Map();
  const painted = runInNewContext(WAIT_FOR_PAINT_JS, {
    requestAnimationFrame: callback => frames.push(callback),
    setTimeout(callback, ms) {
      timers.set(ms, callback);
      return ms;
    },
    clearTimeout: id => timers.delete(id),
  });
  return { painted, frames, timers };
}

test('paint measurement waits for both animation frames and clears the deadline', async () => {
  const { painted, frames, timers } = simulatePaint();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(timers.size, 1);
  assert.equal(frames.length, 1);
  frames.shift()();
  await painted;
  assert.equal(timers.size, 0);
});

test('a stalled renderer fails the measurement instead of reporting a paint time', async () => {
  for (const framesDelivered of [0, 1]) {
    const { painted, frames, timers } = simulatePaint();
    if (framesDelivered) frames.shift()();
    timers.get(12_000)();
    await assert.rejects(painted, /No two paint frames within 12s/);
  }
});

function hasHarnessModules() {
  if (!fs.existsSync(JSONL_LIB)) return false;
  try {
    const requireFromJsonl = createRequire(path.join(JSONL_DIR, 'package.json'));
    const dshSessionPath = requireFromJsonl.resolve('@deepseek-ai/dsh-session');
    const requireFromSession = createRequire(dshSessionPath);
    requireFromSession.resolve('@deepseek-ai/dsh-llm');
    requireFromJsonl.resolve('@deepseek-ai/cordis');
    return true;
  } catch (error) {
    if (error && (error.code === 'MODULE_NOT_FOUND' || error.code === 'ERR_MODULE_NOT_FOUND')) {
      return false;
    }
    throw error;
  }
}

async function loadHarnessModules() {
  const requireFromJsonl = createRequire(path.join(JSONL_DIR, 'package.json'));
  const dshSessionPath = requireFromJsonl.resolve('@deepseek-ai/dsh-session');
  const requireFromSession = createRequire(dshSessionPath);
  const dshSession = await import(pathToFileURL(dshSessionPath).href);
  const dshLlm = await import(pathToFileURL(requireFromSession.resolve('@deepseek-ai/dsh-llm')).href);
  const { Context: CordisContext } = await import(pathToFileURL(requireFromJsonl.resolve('@deepseek-ai/cordis')).href);
  const { JsonlSessionPersistence } = await import(pathToFileURL(path.join(JSONL_DIR, 'lib', 'index.js')).href);
  return { dshSession, dshLlm, CordisContext, JsonlSessionPersistence };
}

test('buildSessionEvents builds contiguous events with original turns, text, title, and tool calls', async (t) => {
  if (!requirePrerequisite(t, hasHarnessModules(), 'Harness dependencies not installed')) return;
  const { dshLlm } = await loadHarnessModules();
  const { baseTime, events } = buildSessionEvents('perf-test-4', '测试对话 4轮', 4, 2, 60_000, dshLlm);

  assert.equal(events.length > 0, true);
  assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index));
  assert.equal(events[0].type, 'user/message');
  assert.equal(events[0].data.role, 'user');
  assert.equal(events[0].data.content[0].text, 'Turn 1 prompt: 请分析模块 1 的状态机实现并给出优化建议。');
  assert.equal(events[0].time, baseTime + 1);
  assert.equal(events.at(-1).time, baseTime + events.length);

  const title = events.find((event) => event.type === 'session/title');
  assert.ok(title);
  assert.equal(title.data.title, '测试对话 4轮');
  assert.deepEqual(title.data.messageSeqs, [events[0].seq]);

  const toolCalls = events.filter((event) => event.type === 'tool/call');
  const toolResults = events.filter((event) => event.type === 'tool/result');
  assert.equal(toolCalls.length, 8, 'turns 2 and 4 each issue four tool calls');
  assert.equal(toolResults.length, 8);
  assert.equal(toolCalls[0].data.callId, 'call-perf-test-4-2-0');
  assert.equal(toolResults[0].data.message.source.callId, toolCalls[0].data.callId);
  assert.equal(toolResults[0].surfaceOp, 'append');
  assert.deepEqual(toolResults[0].sourceEventSeqs, [toolCalls[0].seq]);
  assert.equal(events.filter((event) => event.type === 'turn/end').length, 4);
});

test('seeded session events persist through JsonlSessionPersistence and read back intact', async (t) => {
  if (!requirePrerequisite(t, hasHarnessModules(), 'Harness dependencies not installed')) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-session-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { dshSession, dshLlm, CordisContext, JsonlSessionPersistence } = await loadHarnessModules();

  const id = 'perf-roundtrip-4';
  const title = '持久化回归 4轮';
  const { baseTime, events } = buildSessionEvents(id, title, 4, 2, 60_000, dshLlm);
  const pers = new JsonlSessionPersistence(new CordisContext(), { root, compression: 'zstd', listConcurrency: 3 });
  const handle = await pers.create({
    version: dshSession.SESSION_FORMAT_VERSION,
    id,
    cwd: root,
    createdAt: baseTime,
    isSeeded: false,
    delegationDepth: 0,
  });
  await handle.append(events);
  await handle.close();

  const reader = await pers.open(id, { access: 'read' });
  const loaded = await reader.read(0);
  await reader.close();

  assert.equal(loaded.events.length, events.length);
  assert.deepEqual(loaded.events.map((event) => event.seq), events.map((_, index) => index));
  const firstUser = loaded.events.find((event) => event.type === 'user/message');
  assert.equal(firstUser.data.role, 'user');
  assert.equal(firstUser.data.content[0].text, 'Turn 1 prompt: 请分析模块 1 的状态机实现并给出优化建议。');
  const loadedTitle = loaded.events.find((event) => event.type === 'session/title');
  assert.equal(loadedTitle.data.title, title);
  assert.deepEqual(loadedTitle.data.messageSeqs, [firstUser.seq]);

  const toolCall = loaded.events.find((event) => event.type === 'tool/call');
  const toolResult = loaded.events.find((event) => event.type === 'tool/result' && event.sourceEventSeqs?.includes(toolCall.seq));
  assert.ok(toolCall, 'tool-call turn must survive persistence');
  assert.ok(toolResult, 'tool-result referencing its tool/call must survive persistence');
  assert.equal(toolResult.data.message.source.callId, toolCall.data.callId);
  assert.equal(loaded.events.filter((event) => event.type === 'turn/end').length, 4);
});
