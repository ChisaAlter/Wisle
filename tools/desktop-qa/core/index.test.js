'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {
  sleep,
  waitUntil,
  pageEval,
  pageEvalHelpers,
  pageScript,
  makeRecorder,
  remoteHasError,
  summarizeRemoteQaDetail,
} = require('./index');

test('waitUntil returns first truthy value when no isReady predicate is given', async () => {
  let calls = 0;
  const result = await waitUntil(async () => {
    calls += 1;
    return calls >= 3 ? { ready: true, calls } : null;
  }, 500, 5);
  assert.deepEqual(result, { ready: true, calls: 3 });
});

test('waitUntil with isReady returns null on timeout even when probe returns partial truthy objects', async () => {
  let calls = 0;
  const result = await waitUntil(
    async () => {
      calls += 1;
      return { mounted: true, ready: false };
    },
    30,
    5,
    (value) => Boolean(value?.ready),
  );
  assert.equal(result, null);
  assert.ok(calls >= 1);
});

test('waitUntil with isReady returns the matching object once predicate passes', async () => {
  let calls = 0;
  const result = await waitUntil(
    async () => {
      calls += 1;
      return { step: calls, ready: calls === 2 };
    },
    500,
    5,
    (value) => Boolean(value?.ready),
  );
  assert.deepEqual(result, { step: 2, ready: true });
});

test('pageEval serializes variadic arguments and injects PAGE_HELPERS', async () => {
  /** @type {string[]} */
  const scripts = [];
  const wc = {
    async executeJavaScript(code) {
      scripts.push(code);
      return vm.runInNewContext(code, {
        document: { querySelectorAll: () => [] },
        getComputedStyle: () => ({}),
      });
    },
  };
  const out = await pageEval(wc, (prefix, count, flag) => ({
    joined: `${prefix}:${count}:${flag}`,
    hasHelper: typeof dshShown === 'function',
  }), 'qa', 42, true);
  assert.deepEqual({ ...out }, { joined: 'qa:42:true', hasHelper: true });
  assert.equal(scripts.length, 1);
});

test('pageEvalHelpers passes DshPageHelpers first followed by variadic args', async () => {
  const wc = {
    async executeJavaScript(code) {
      return vm.runInNewContext(code, {
        document: { querySelectorAll: () => [] },
        getComputedStyle: () => ({}),
      });
    },
  };
  const out = await pageEvalHelpers(wc, (helpers, label) => ({
    label,
    hasShown: typeof helpers.dshShown === 'function',
    hasFind: typeof helpers.dshFind === 'function',
  }), 'hello');
  assert.deepEqual({ ...out }, { label: 'hello', hasShown: true, hasFind: true });
});

test('composer Select All uses the same primary modifier in the editor, Electron and CDP', async () => {
  const { primaryShortcut } = require('./index');
  const events = [];
  const wc = {
    async executeJavaScript(code) {
      return vm.runInNewContext(code, {
        KeyboardEvent: class {
          constructor(type, options) { Object.assign(this, { type }, options); }
        },
        window: { getSelection: () => null },
        document: { querySelector: () => ({
          focus() {},
          dispatchEvent(event) { events.push(event); },
        }) },
      });
    },
  };
  await pageEvalHelpers(wc, ({ dshSelectComposerAll, dshComposerInput }) => dshSelectComposerAll(dshComposerInput()));
  const mac = process.platform === 'darwin';
  assert.equal(events.length, 1);
  assert.equal(events[0].code, 'KeyA');
  assert.equal(events[0].ctrlKey, !mac);
  assert.equal(events[0].metaKey, mac);
  assert.equal(primaryShortcut.electron, mac ? 'meta' : 'control');
  assert.equal(primaryShortcut.cdp, mac ? 4 : 2);
});

test('composer waits for editor commits before falling back to replacement input', async () => {
  for (const command of ['insert', 'unsupported', 'partial']) {
    let replacements = 0;
    const composer = {
      innerText: '',
      focus() {},
      closest: () => null,
      getBoundingClientRect: () => ({ width: 300, height: 66 }),
      getAttribute: name => name === 'contenteditable' ? 'true' : null,
      dispatchEvent(event) {
        if (event.type !== 'beforeinput') return;
        replacements++;
        queueMicrotask(() => { composer.innerText += event.data; });
      },
    };
    class TestEvent {
      constructor(type, options) { Object.assign(this, { type }, options); }
    }
    const wc = {
      async executeJavaScript(code) {
        return vm.runInNewContext(code, {
          KeyboardEvent: TestEvent,
          InputEvent: TestEvent,
          window: { getSelection: () => null },
          getComputedStyle: () => ({}),
          document: {
            querySelector: () => composer,
            execCommand(action, showUI, text) {
              if (command === 'unsupported') return false;
              queueMicrotask(() => { composer.innerText = command === 'partial' ? text[0] : text; });
              return true;
            },
          },
        });
      },
    };
    const ok = await pageScript(wc, 'return dshSetComposerText(args.value);', { value: '$fo' });
    assert.equal(replacements, command === 'unsupported' ? 1 : 0, command);
    assert.equal(ok, command !== 'partial', command);
    assert.equal(composer.innerText, command === 'partial' ? '$' : '$fo', command);
  }
});

test('pageScript passes serialized args and evaluates body with PAGE_HELPERS', async () => {
  const wc = {
    async executeJavaScript(code) {
      return vm.runInNewContext(code, {
        document: { querySelectorAll: () => [] },
        getComputedStyle: () => ({}),
      });
    },
  };
  const out = await pageScript(wc, 'return { route: args.route, ok: typeof dshDialog === "function" };', {
    route: 'custom-qa',
  });
  assert.deepEqual({ .../** @type {Record<string, unknown>} */ (out) }, { route: 'custom-qa', ok: true });
});

test('makeRecorder records PASS, SKIP (optional), and FAIL with configurable tag and detail truncation', () => {
  /** @type {any[]} */
  const steps = [];
  /** @type {string[]} */
  const logs = [];
  const record = makeRecorder(steps, {
    tag: '[DSH_QA_CUSTOM]',
    maxDetail: 10,
    logger: (line) => logs.push(line),
  });

  record('step.pass', true, 'ok');
  record('step.skip', false, 'not applicable', true);
  record('step.fail', false, '0123456789abcdef');

  assert.deepEqual(steps, [
    { name: 'step.pass', ok: true, detail: 'ok' },
    { name: 'step.skip', ok: false, detail: 'not applic', optional: true },
    { name: 'step.fail', ok: false, detail: '0123456789' },
  ]);
  assert.deepEqual(logs, [
    '[DSH_QA_CUSTOM] PASS step.pass — ok',
    '[DSH_QA_CUSTOM] SKIP step.skip — not applic',
    '[DSH_QA_CUSTOM] FAIL step.fail — 0123456789',
  ]);
});

test('remoteHasError detects non-empty strings and non-nullish values while ignoring blank/nullish', () => {
  assert.equal(remoteHasError(null), false);
  assert.equal(remoteHasError(undefined), false);
  assert.equal(remoteHasError({}), false);
  assert.equal(remoteHasError({ error: '' }), false);
  assert.equal(remoteHasError({ error: '   ' }), false);
  assert.equal(remoteHasError({ error: null }), false);
  assert.equal(remoteHasError({ error: 'EADDRINUSE' }), true);
  assert.equal(remoteHasError({ error: { code: 500 } }), true);
});

test('summarizeRemoteQaDetail omits tokens and pairing URLs', () => {
  assert.equal(summarizeRemoteQaDetail(null), 'no snapshot');
  const summary = summarizeRemoteQaDetail({
    available: true,
    enabled: true,
    listening: true,
    port: 3180,
    mode: 'lan',
    token: 'secret-token-value',
    urls: [{ pairingUrl: 'http://127.0.0.1/#offer=secret' }],
  });
  assert.equal(summary.includes('secret-token-value'), false);
  assert.equal(summary.includes('#offer='), false);
  assert.match(summary, /available=true enabled=true listening=true port=3180 mode=lan tokenPresent=true urls=1/);
});

test('sleep resolves asynchronously', async () => {
  await sleep(1);
});
