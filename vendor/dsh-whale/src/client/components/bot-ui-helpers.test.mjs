import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBotRelativeTime,
  formatBytes,
  isImeComposing,
  isReadOnlyManagedBotFile,
  stripMarkdownPreview,
} from './bot-ui-helpers.ts';

test('isImeComposing detects native composing, keyCode 229, and Process key', () => {
  assert.equal(isImeComposing({ key: 'Enter', nativeEvent: { isComposing: true } }), true);
  assert.equal(isImeComposing({ key: 'Enter', isComposing: true }), true);
  assert.equal(isImeComposing({ key: 'Enter', nativeEvent: { keyCode: 229 } }), true);
  assert.equal(isImeComposing({ key: 'Process' }), true);
  assert.equal(isImeComposing({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } }), false);
});

test('stripMarkdownPreview strips bold, code, links, headings and clamps cleanly', () => {
  const raw = '## **结论先行**\n请检查 `notes.txt` 与 [设计文档](https://example.com/doc) 中的 *关键* 指标';
  assert.equal(stripMarkdownPreview(raw), '结论先行 请检查 notes.txt 与 设计文档 中的 关键 指标');
  const clamped = stripMarkdownPreview('**abcdefghij**', 6);
  assert.equal(clamped, 'abcde…');
});

test('formatBytes formats bytes cleanly across B/KB/MB', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(281), '281 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(1572864), '1.5 MB');
});

test('formatBotRelativeTime localizes Chinese and English consistently without mixing', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatBotRelativeTime(now - 20_000, now, 'zh-CN'), '刚刚');
  assert.equal(formatBotRelativeTime(now - 180_000, now, 'zh-CN'), '3 分钟前');
  assert.equal(formatBotRelativeTime(now - 7_200_000, now, 'zh-CN'), '2 小时前');
  assert.equal(formatBotRelativeTime(now - 172_800_000, now, 'zh-CN'), '2 天前');
  assert.equal(formatBotRelativeTime(now - 180_000, now, 'en-US'), '3m');
});

test('isReadOnlyManagedBotFile protects managed config while keeping SOUL/NOTES/CREW editable', () => {
  assert.equal(isReadOnlyManagedBotFile('bot.json'), true);
  assert.equal(isReadOnlyManagedBotFile('AGENTS.md'), true);
  assert.equal(isReadOnlyManagedBotFile('.whale/bot-tools.json'), true);
  assert.equal(isReadOnlyManagedBotFile('_meta/state.db'), true);
  assert.equal(isReadOnlyManagedBotFile('SOUL.md'), false);
  assert.equal(isReadOnlyManagedBotFile('NOTES.md'), false);
  assert.equal(isReadOnlyManagedBotFile('CREW.md'), false);
  assert.equal(isReadOnlyManagedBotFile('memory/topic.md'), false);
});
