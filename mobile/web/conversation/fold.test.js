import test from 'node:test';
import assert from 'node:assert/strict';
import { createEventFolder, foldEvents, groupTurns, toolDetailView } from './fold.js';

test('foldEvents builds user, assistant, and tool bubbles', () => {
  const rows = foldEvents([
    {
      event: {
        type: 'user/message',
        seq: 1,
        time: 1,
        data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
      },
    },
    {
      event: { type: 'assistant/chunk', seq: 2, time: 2, data: { chunk: { type: 'text', text: '帮' } } },
    },
    {
      event: { type: 'assistant/chunk', seq: 3, time: 3, data: { chunk: { type: 'text', text: '你' } } },
    },
    {
      event: {
        type: 'assistant/message',
        seq: 4,
        time: 4,
        data: { message: { content: [{ type: 'text', text: '帮你' }] } },
      },
    },
    {
      event: { type: 'tool/call', seq: 5, time: 5, data: { name: 'read_file', callId: 'c1' } },
      view: { for: 'call', view: { card: 'read_file' } },
    },
  ]);
  assert.equal(rows[0].role, 'user');
  assert.equal(rows[0].text, '你好');
  assert.deepEqual(rows[0].images, []);
  assert.equal(rows[1].role, 'assistant');
  assert.equal(rows[1].text, '帮你');
  assert.equal(rows[2].role, 'tool');
  assert.equal(rows[2].card, 'read_file');
});

test('foldEvents keeps attachment-only history images for lazy reads', () => {
  const rows = foldEvents([{
    event: {
      type: 'user/message', seq: 3,
      data: {
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '看图' },
          { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png' } },
        ],
      },
    },
  }]);
  assert.deepEqual(rows[0].images, [
    { mediaType: 'image/png', data: '', attachmentId: 'att-1', attachment: { attachmentId: 'att-1', mediaType: 'image/png' } },
  ]);
});

test('foldEvents preserves complete ImageAttachmentRef metadata and copies the reference', () => {
  const ref = {
    attachmentId: 'sha256:abc123',
    mediaType: 'image/png',
    bytes: 134,
    width: 32,
    height: 32,
    name: 'blue.png',
    originalDimensions: { width: 64, height: 64 },
  };
  const block = { type: 'image', attachment: ref };
  const rows = foldEvents([{
    event: {
      type: 'user/message', seq: 4,
      data: { source: { kind: 'user' }, content: [block, { type: 'image', mediaType: 'image/jpeg', data: 'aGk=' }] },
    },
  }]);
  assert.deepEqual(rows[0].images, [
    { mediaType: 'image/png', data: '', attachmentId: 'sha256:abc123', attachment: { ...ref } },
    { mediaType: 'image/jpeg', data: 'aGk=' },
  ]);
  assert.notEqual(rows[0].images[0].attachment, ref);
  ref.bytes = 999;
  assert.equal(rows[0].images[0].attachment.bytes, 134);
  assert.deepEqual(rows[0].images[1], { mediaType: 'image/jpeg', data: 'aGk=' });
});

test('foldEvents ignores array attachment payloads and still folds valid refs alongside them', () => {
  const rows = foldEvents([{
    event: {
      type: 'user/message', seq: 5,
      data: {
        source: { kind: 'user' },
        content: [
          { type: 'image', mediaType: 'image/png', attachment: ['not-a-ref'] },
          { type: 'image', mediaType: 'image/webp', attachment: { attachmentId: 'att-webp', mediaType: 'image/webp', bytes: 10, width: 2, height: 3 } },
        ],
      },
    },
  }]);
  assert.deepEqual(rows[0].images, [{
    mediaType: 'image/webp',
    data: '',
    attachmentId: 'att-webp',
    attachment: { attachmentId: 'att-webp', mediaType: 'image/webp', bytes: 10, width: 2, height: 3 },
  }]);
});

// 对应 Android Fold.kt imagesFromBlocks。
test('foldEvents keeps image blocks on user bubbles', () => {
  const rows = foldEvents([
    {
      event: {
        type: 'user/message',
        seq: 1,
        data: {
          id: 'm1',
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '看这张图' },
            { type: 'image', mediaType: 'image/png', data: 'aGk=' },
            { type: 'image', mediaType: 'image/jpeg' },
          ],
        },
      },
    },
  ]);
  assert.equal(rows[0].text, '看这张图');
  assert.deepEqual(rows[0].images, [{ mediaType: 'image/png', data: 'aGk=' }]);
});

test('foldEvents displays agent-message user rows while filtering internal notices', () => {
  const rows = foldEvents([
    {
      event: {
        type: 'user/message',
        seq: 1,
        time: 1,
        data: {
          id: 'm-subagent-1',
          source: { kind: 'agent-message', from: 'coordinator' },
          content: [{ type: 'text', text: '请审查子代理协议改动' }],
        },
      },
    },
    {
      event: {
        type: 'user/message',
        seq: 2,
        time: 2,
        data: {
          id: 'm-notice-1',
          source: { kind: 'plan-mode', form: 'notice', summary: 'plan' },
          content: [{ type: 'text', text: 'The user switched this session to plan mode.' }],
        },
      },
    },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, 'user');
  assert.equal(rows[0].id, 'm-subagent-1');
  assert.equal(rows[0].text, '请审查子代理协议改动');
});

test('foldEvents renders ChisaCode projected timeline entries', () => {
  const rows = foldEvents([
    { seqStart: 1, item: { type: 'user_message', messageId: 'u1', text: '检查远程' } },
    { seqStart: 2, item: { type: 'assistant_message', messageId: 'a1', text: '正在检查' } },
    {
      seqStart: 3,
      item: {
        type: 'tool_call',
        callId: 'tool-1',
        name: 'read',
        status: 'completed',
      },
    },
    { seqStart: 4, item: { type: 'error', message: '连接中断' } },
  ]);

  assert.deepEqual(rows.map(row => [row.role, row.text, row.card || '']), [
    ['user', '检查远程', ''],
    ['assistant', '正在检查', ''],
    ['tool', 'read', '已完成'],
    ['error', '连接中断', ''],
  ]);
});

test('foldEvents keeps todo, compaction, turn_changes, and unknown items visible', () => {
  const rows = foldEvents([
    {
      seqStart: 1,
      item: {
        type: 'todo',
        items: [
          { text: '写测试', completed: true },
          { text: '跑测试', completed: false },
        ],
      },
    },
    { seqStart: 2, item: { type: 'compaction', status: 'completed' } },
    {
      seqStart: 3,
      item: {
        type: 'turn_changes',
        changeSummary: '改了两个文件',
        changedFiles: [{ path: 'a.js', additions: 3, deletions: 1 }],
      },
    },
    { seqStart: 4, item: { type: 'reasoning', text: '思考中' } },
    { seqStart: 5, item: { type: 'generative_ui', title: '图表' } },
    { seqStart: 6, item: { type: 'brand_new_kind' } },
  ]);

  assert.equal(rows[0].role, 'todo');
  assert.deepEqual(rows[0].items, [
    { text: '写测试', completed: true },
    { text: '跑测试', completed: false },
  ]);
  assert.deepEqual([rows[1].role, rows[1].text], ['meta', '上下文已压缩']);
  assert.equal(rows[2].role, 'changes');
  assert.deepEqual(rows[2].files, [{ path: 'a.js', additions: 3, deletions: 1 }]);
  assert.deepEqual([rows[3].role, rows[3].text], ['reasoning', '思考中']);
  assert.match(rows[4].text, /图表/);
  assert.deepEqual([rows[5].role, rows[5].text], ['meta', '暂不支持此消息。']);
});

test('toolDetailView summarizes each detail shape and keeps unknowns visible', () => {
  assert.deepEqual(toolDetailView({ type: 'shell', command: 'npm test', output: 'ok' }), {
    summary: 'npm test', body: 'ok', bodyKind: 'code',
  });
  assert.deepEqual(toolDetailView({ type: 'edit', filePath: 'a.js', unifiedDiff: '+x' }), {
    summary: 'a.js', body: '+x', bodyKind: 'code',
  });
  assert.deepEqual(
    toolDetailView({ type: 'search', query: 'foo', numMatches: 2, numFiles: 1, filePaths: ['a.js'] }),
    { summary: 'foo — 2 处匹配 · 1 个文件', body: 'a.js', bodyKind: 'code' },
  );
  assert.deepEqual(toolDetailView({ type: 'plan', text: '# plan' }), {
    summary: '', body: '# plan', bodyKind: 'markdown',
  });
  assert.equal(
    toolDetailView({ type: 'sub_agent', description: '子任务', childSessionId: 'c1' }).childSessionId,
    'c1',
  );
  assert.deepEqual(toolDetailView({ type: 'mystery', input: { a: 1 } }), {
    summary: 'mystery', body: JSON.stringify({ a: 1 }, null, 2), bodyKind: 'code',
  });
  assert.equal(toolDetailView(null), null);
});

test('foldEvents extracts whaleUi metadata from streaming and settled render_ui tool calls', () => {
  const streamingRows = foldEvents([
    { event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
    {
      event: {
        type: 'tool/call',
        seq: 2,
        data: {
          callId: 'ui-1',
          name: 'render_ui',
          arguments: '{"language":"whale-ui","program":"root = Col([\\n  Title(\\"实时面板\\", \\"xl\\")',
          turn: 1,
        },
      },
    },
  ]);
  assert.equal(streamingRows.length, 1);
  assert.equal(streamingRows[0].role, 'tool');
  assert.deepEqual(streamingRows[0].whaleUi, {
    language: 'whale-ui',
    program: 'root = Col([\n  Title("实时面板", "xl")',
    title: '实时面板',
    streaming: true,
  });

  const settledRows = foldEvents([
    { event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
    {
      event: {
        type: 'tool/call',
        seq: 2,
        data: {
          callId: 'ui-1',
          name: 'render_ui',
          arguments: JSON.stringify({ program: 'root = Col([Title("旧草稿", "xl")])' }),
          turn: 1,
        },
      },
    },
    {
      event: {
        type: 'tool/result',
        seq: 3,
        data: {
          message: {
            source: { callId: 'ui-1', name: 'render_ui' },
            content: [{ type: 'tool-result', toolCallId: 'ui-1', content: [{ type: 'text', text: 'ready' }] }],
          },
          meta: {
            whaleUi: {
              version: 1,
              language: 'whale-ui',
              program: 'root = Col([Title("预算计算器", "xl")])',
            },
          },
        },
      },
    },
    { event: { type: 'turn/end', seq: 4, data: { turn: 1 } } },
  ]);
  assert.equal(settledRows.length, 1);
  assert.deepEqual(settledRows[0].whaleUi, {
    language: 'whale-ui',
    program: 'root = Col([Title("预算计算器", "xl")])',
    title: '预算计算器',
    streaming: false,
  });
});

test('groupTurns keeps render_ui Whale UI rows visible outside collapsed turn-process disclosures', () => {
  const rows = foldEvents([
    { event: { type: 'user/message', seq: 1, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '做个计算器' }] } } },
    { event: { type: 'turn/start', seq: 2, data: { turn: 1 } } },
    { event: { type: 'tool/call', seq: 3, data: { callId: 'c1', name: 'read', arguments: '{"path":"a.js"}', turn: 1 } } },
    { event: { type: 'tool/result', seq: 4, data: { message: { source: { callId: 'c1' }, content: [{ type: 'tool-result', content: [] }] } } } },
    {
      event: {
        type: 'tool/call',
        seq: 5,
        data: {
          callId: 'ui-1',
          name: 'render_ui',
          arguments: JSON.stringify({ program: 'root = Col([Title("计算器", "xl")])' }),
          turn: 1,
        },
      },
    },
    {
      event: {
        type: 'tool/result',
        seq: 6,
        data: {
          message: { source: { callId: 'ui-1', name: 'render_ui' }, content: [{ type: 'tool-result', content: [] }] },
          meta: { whaleUi: { version: 1, language: 'whale-ui', program: 'root = Col([Title("计算器", "xl")])' } },
        },
      },
    },
    { event: { type: 'assistant/message', seq: 7, data: { turn: 1, message: { content: [{ type: 'text', text: '已生成交互界面。' }] } } } },
    { event: { type: 'turn/end', seq: 8, data: { turn: 1 } } },
  ]);
  const grouped = groupTurns(rows);
  assert.deepEqual(grouped.map((row) => [row.role, row.id]), [
    ['user', 'u1'],
    ['turn-process', 'turn-process-1-c1'],
    ['tool', 'ui-1'],
    ['assistant', 'assistant-7'],
  ]);
  assert.equal(grouped[2].whaleUi?.title, '计算器');
});

test('createEventFolder matches full foldEvents and groupTurns across streaming ticks, tail replacement, and prepends', () => {
  const folder = createEventFolder();
  let events = [
    { event: { type: 'user/message', seq: 1, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] } } },
    { event: { type: 'turn/start', seq: 2, data: { turn: 1 } } },
    { event: { type: 'tool/call', seq: 3, data: { callId: 'c1', name: 'read', arguments: '{"path":"a.js"}', turn: 1 } } },
    { event: { type: 'tool/result', seq: 4, data: { message: { source: { callId: 'c1' }, content: [{ type: 'tool-result', content: [{ type: 'text', text: 'ok' }] }] } } } },
    { event: { type: 'assistant/message', seq: 5, data: { turn: 1, message: { content: [{ type: 'text', text: 'done 1' }] } } } },
    { event: { type: 'turn/end', seq: 6, data: { turn: 1 } } },
    { event: { type: 'user/message', seq: 7, data: { id: 'u2', source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] } } },
    { event: { type: 'turn/start', seq: 8, data: { turn: 2 } } },
  ];

  const firstGrouped = folder.foldAndGroup(events, { running: true });
  assert.deepEqual(folder.fold(events), foldEvents(events));
  assert.deepEqual(firstGrouped, groupTurns(foldEvents(events), { running: true }));

  // Stream 20 chunks incrementally; historical turn rows must keep identical object references.
  let histUserRow = null;
  let histProcessRow = null;
  let histAnswerRow = null;
  for (let i = 0; i < 20; i += 1) {
    events = [
      ...events,
      { event: { type: 'assistant/chunk', seq: 9 + i, data: { turn: 2, chunk: { type: 'text-delta', index: 0, text: `tok${i} ` } } } },
    ];
    const incRows = folder.fold(events);
    const incGrouped = folder.foldAndGroup(events, { running: true });
    assert.deepEqual(incRows, foldEvents(events));
    assert.deepEqual(incGrouped, groupTurns(foldEvents(events), { running: true }));
    if (i === 0) {
      histUserRow = incGrouped[0];
      histProcessRow = incGrouped[1];
      histAnswerRow = incGrouped[2];
    } else {
      assert.equal(incGrouped[0], histUserRow);
      assert.equal(incGrouped[1], histProcessRow);
      assert.equal(incGrouped[2], histAnswerRow);
    }
  }

  // Replace streaming chunks with final committed assistant/message + turn/end (like mergeLatestHistory).
  events = [
    ...events.slice(0, 8),
    { event: { type: 'assistant/message', seq: 30, data: { turn: 2, message: { content: [{ type: 'text', text: 'final 2' }] } } } },
    { event: { type: 'turn/end', seq: 31, data: { turn: 2 } } },
  ];
  assert.deepEqual(folder.fold(events), foldEvents(events));
  assert.deepEqual(folder.foldAndGroup(events, { running: false }), groupTurns(foldEvents(events), { running: false }));
  // Historical turn 1 rows still preserved from checkpoint!
  assert.equal(folder.foldAndGroup(events, { running: false })[0], histUserRow);
  assert.equal(folder.foldAndGroup(events, { running: false })[1], histProcessRow);

  // Prepend older history (like loadOlderMessages) falls back cleanly and matches full fold.
  const prepended = [
    { event: { type: 'user/message', seq: 0, data: { id: 'u0', source: { kind: 'user' }, content: [{ type: 'text', text: 'older' }] } } },
    ...events,
  ];
  assert.deepEqual(folder.fold(prepended), foldEvents(prepended));
  assert.deepEqual(folder.foldAndGroup(prepended, { running: false }), groupTurns(foldEvents(prepended), { running: false }));
});

test('keeps original XML, blank lines and code, omitting only appended state blocks', () => {
  const tag = '<whale-ui-state surface="s1:tool:ui" title="Budget">\n{"$qty":1}\n</whale-ui-state>';
  const original = 'Example:\r\n\r\n```xml\r\n' + tag + '\r\n```\r\n';
  const content = [original, '\n\n' + tag, '\n\n' + tag.replace('surface=', 'origin="whale-ui" surface=')]
    .map(text => ({ type: 'text', text }));
  const rows = foldEvents([
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content } },
    { seqStart: 2, item: { type: 'user_message', text: 'joined', content } },
    { seqStart: 3, item: { type: 'user_message', text: tag } },
    { type: 'user/message', seq: 4, data: { source: { kind: 'user' }, content: [content[1]] } },
  ]);
  assert.deepEqual(rows.map(row => row.text), [original, original, tag, '\n\n' + tag]);
});

test('foldEvents extracts streaming, settled, and projected render_ui state-patch payloads without dropping them', () => {
  const streamingRows = foldEvents([
    { event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
    {
      event: {
        type: 'tool/call',
        seq: 2,
        data: {
          callId: 'patch-1',
          name: 'render_ui',
          arguments: '{"targetId":"latest","statePatch":{"$budget":50',
          turn: 1,
        },
      },
    },
  ]);
  assert.equal(streamingRows.length, 1);
  assert.deepEqual(streamingRows[0].whaleUi, {
    outcome: 'pending',
    mode: 'state-patch',
    targetId: 'latest',
    statePatch: null,
    callId: 'patch-1',
    streaming: true,
  });

  const settledRows = foldEvents([
    { event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
    {
      event: {
        type: 'tool/call',
        seq: 2,
        data: {
          callId: 'patch-1',
          name: 'render_ui',
          arguments: JSON.stringify({ targetId: 'latest', statePatch: { $budget: 5000, $region: 'CN' } }),
          turn: 1,
        },
      },
    },
    {
      event: {
        type: 'tool/result',
        seq: 3,
        data: {
          message: {
            source: { callId: 'patch-1', name: 'render_ui' },
            content: [{ type: 'tool-result', content: [{ type: 'text', text: 'updated' }] }],
          },
          meta: {
            whaleUi: {
              version: 1,
              mode: 'state-patch',
              targetId: 'latest',
              statePatch: { $budget: 5000, $region: 'CN' },
            },
          },
        },
      },
    },
    { event: { type: 'turn/end', seq: 4, data: { turn: 1 } } },
  ]);
  assert.deepEqual(settledRows[0].whaleUi, {
    outcome: 'confirmed',
    mode: 'state-patch',
    targetId: 'latest',
    statePatch: { $budget: 5000, $region: 'CN' },
    callId: 'patch-1',
    streaming: false,
  });

  const projectedRows = foldEvents([
    {
      seqStart: 10,
      item: {
        type: 'tool_call',
        callId: 'patch-2',
        name: 'render_ui',
        status: 'completed',
        meta: {
          whaleUi: {
            version: 1,
            mode: 'state-patch',
            targetId: 'sess-1:tool:ui-1',
            statePatch: { $tab: 'summary' },
          },
        },
      },
    },
  ]);
  assert.deepEqual(projectedRows[0].whaleUi, {
    outcome: 'confirmed',
    mode: 'state-patch',
    targetId: 'sess-1:tool:ui-1',
    statePatch: { $tab: 'summary' },
    callId: 'patch-2',
    streaming: false,
  });
});
