'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateFileUploadPayload,
  buildRemoteEventOutcome,
} = require('./dshd-host-rpc-spec');

const MAX_FILE_UPLOAD_BYTES = 10 * 1024 * 1024;
const VALID_B64 = Buffer.from('hello wisle').toString('base64');

test('validateFileUploadPayload strips whitespace from base64 and accepts nested or flat payloads', () => {
  const spaced = `  ${VALID_B64.slice(0, 4)}\r\n\t${VALID_B64.slice(4)}  `;

  assert.deepEqual(validateFileUploadPayload({
    args: {
      agentId: '  agent-1  ',
      request: { data: spaced, name: '  notes.txt  ' },
    },
  }), {
    args: {
      agentId: 'agent-1',
      request: { data: VALID_B64, name: 'notes.txt' },
    },
  });

  // Falls back to sessionId when agentId is absent or blank, and accepts flat payload.
  assert.deepEqual(validateFileUploadPayload({
    agentId: '   ',
    sessionId: '  sess-42  ',
    data: VALID_B64,
  }), {
    args: {
      agentId: 'sess-42',
      request: { data: VALID_B64 },
    },
  });

  // Prefers agentId over sessionId when both are provided.
  assert.deepEqual(validateFileUploadPayload({
    args: {
      agentId: 'agent-primary',
      sessionId: 'sess-fallback',
      data: VALID_B64,
    },
  }), {
    args: {
      agentId: 'agent-primary',
      request: { data: VALID_B64 },
    },
  });
});

test('validateFileUploadPayload rejects missing or blank agentId and sessionId', () => {
  for (const bad of [null, undefined, [], {}, { agentId: '' }, { agentId: '   ', sessionId: '  ' }]) {
    assert.throws(
      () => validateFileUploadPayload(bad),
      /fileUploads\.upload 缺少会话 agentId/,
    );
  }
});

test('validateFileUploadPayload validates base64 encoding and decoded byte limits', () => {
  for (const nonString of [undefined, null, 123, {}, []]) {
    assert.throws(
      () => validateFileUploadPayload({ agentId: 'a1', data: nonString }),
      /必须是 Base64 字符串/,
    );
  }

  for (const invalidB64 of ['', '   \n\t ', 'abc', 'ab$d', '====', 'YWJj===', '=YWJ']) {
    assert.throws(
      () => validateFileUploadPayload({ agentId: 'a1', data: invalidB64 }),
      /不是有效的 Base64 编码/,
    );
  }

  // Valid base64 syntax that decodes to 0 bytes ("==" is length 2 so fails length%4,
  // while "A===" fails regex; test exact 10 MiB boundary and 10 MiB + 1 byte overflow).
  const exactMax = Buffer.alloc(MAX_FILE_UPLOAD_BYTES, 0x41).toString('base64');
  const exactResult = validateFileUploadPayload({ agentId: 'a1', data: exactMax });
  assert.equal(exactResult.args.request.data.length, exactMax.length);

  const overMaxBytes = Buffer.alloc(MAX_FILE_UPLOAD_BYTES + 1, 0x41).toString('base64');
  assert.throws(
    () => validateFileUploadPayload({ agentId: 'a1', data: overMaxBytes }),
    /上传文件大小超出允许范围/,
  );

  // maxEncodedChars overflow (even with whitespace padding).
  const maxEncodedChars = Math.ceil((MAX_FILE_UPLOAD_BYTES * 4) / 3) + 64 * 1024;
  const overMaxChars = ' '.repeat(maxEncodedChars + 1);
  assert.throws(
    () => validateFileUploadPayload({ agentId: 'a1', data: overMaxChars }),
    /上传文件大小超出允许范围/,
  );

  // 0-byte payload via whitespace-only / empty base64 fails validation.
  assert.throws(
    () => validateFileUploadPayload({ agentId: 'a1', data: '' }),
    /不是有效的 Base64 编码/,
  );
});

test('validateFileUploadPayload sanitizes upload filenames and rejects traversal or control chars', () => {
  // Undefined, null, or blank names omit `name`.
  for (const omitted of [undefined, null, '', '   \t  ']) {
    const res = validateFileUploadPayload({ agentId: 'a1', data: VALID_B64, name: omitted });
    assert.equal('name' in res.args.request, false);
  }

  // Non-string names fail.
  for (const badType of [42, {}, ['a.txt'], true]) {
    assert.throws(
      () => validateFileUploadPayload({ agentId: 'a1', data: VALID_B64, name: badType }),
      /上传文件名格式无效/,
    );
  }

  // Exact 255 characters and embedded double dots are accepted.
  const exact255 = `${'a'.repeat(251)}.txt`;
  assert.equal(
    validateFileUploadPayload({ agentId: 'a1', data: VALID_B64, name: ` ${exact255} ` }).args.request.name,
    exact255,
  );
  assert.equal(
    validateFileUploadPayload({ agentId: 'a1', data: VALID_B64, name: 'draft..v2.md' }).args.request.name,
    'draft..v2.md',
  );

  // Over 255 chars, path separators, `.` and `..` are rejected.
  for (const badName of ['a'.repeat(256), 'dir/file.txt', 'dir\\file.txt', '.', '..', ' .. ']) {
    assert.throws(
      () => validateFileUploadPayload({ agentId: 'a1', data: VALID_B64, name: badName }),
      /上传文件名不能包含路径分隔符或超过 255 字符/,
    );
  }

  // ASCII control characters (< 32) and DEL (127) inside the filename are rejected.
  for (const ctrl of ['bad\x00name.txt', 'bad\x07name.txt', 'bad\nname.txt', 'bad\x1fname.txt', 'bad\x7fname.txt']) {
    assert.throws(
      () => validateFileUploadPayload({ agentId: 'a1', data: VALID_B64, name: ctrl }),
      /上传文件名包含非法控制字符/,
    );
  }
});

test('buildRemoteEventOutcome handles cancelled, answers, allowed-once, and rejected outcomes', () => {
  assert.deepEqual(buildRemoteEventOutcome({ cancelled: true }), {
    kind: 'rejected',
    error: {
      name: 'UserQuestionError',
      code: 'ASK_CANCELLED',
      message: 'the user cancelled ask_user_question',
    },
  });

  // Valid answers with trimmed ids, optional custom string, and non-string custom omitted.
  assert.deepEqual(buildRemoteEventOutcome({
    answers: [
      { id: '  q1  ', selected: ['Option A', 'Option B'], custom: 'extra details' },
      { id: 'q2', selected: [], custom: 123 },
      { id: 'q3', selected: ['Yes'] },
    ],
  }), {
    kind: 'result',
    value: {
      answers: [
        { id: 'q1', selected: ['Option A', 'Option B'], custom: 'extra details' },
        { id: 'q2', selected: [] },
        { id: 'q3', selected: ['Yes'] },
      ],
    },
  });

  assert.deepEqual(buildRemoteEventOutcome({ outcome: 'allowed-once' }), {
    kind: 'result',
    value: 'allowed-once',
  });
  assert.deepEqual(buildRemoteEventOutcome({ outcome: 'rejected' }), {
    kind: 'result',
    value: 'rejected',
  });
});

test('buildRemoteEventOutcome rejects malformed answers, empty answers, and unknown outcomes', () => {
  for (const nonObj of [null, undefined, 'allowed-once', 42, []]) {
    assert.throws(() => buildRemoteEventOutcome(nonObj), /approval outcome 无效/);
  }

  // Invalid answer item shapes.
  for (const badItem of [null, 'q1', [], { id: '', selected: [] }, { id: '   ', selected: [] }, { id: 'q1', selected: 'yes' }]) {
    assert.throws(
      () => buildRemoteEventOutcome({ answers: [badItem] }),
      /问题回答条目格式无效/,
    );
  }

  // Non-string selected label.
  assert.throws(
    () => buildRemoteEventOutcome({ answers: [{ id: 'q1', selected: ['ok', 42] }] }),
    /问题选项值必须是字符串/,
  );

  // Empty answers array without valid outcome, and unknown outcomes.
  for (const badOutcome of [
    { answers: [] },
    { outcome: 'allowed-always' },
    { outcome: '' },
    { outcome: 123 },
    { cancelled: false },
    {},
  ]) {
    assert.throws(() => buildRemoteEventOutcome(badOutcome), /approval outcome 无效/);
  }
});
